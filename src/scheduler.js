import cron from 'node-cron';
import { query } from './db.js';
import { deleteAzureBlob } from './blobStorage.js';

const THAI_MONTH_NAMES = [
  'มกราคม', 'กุมภาพันธ์', 'มีนาคม', 'เมษายน', 'พฤษภาคม', 'มิถุนายน',
  'กรกฎาคม', 'สิงหาคม', 'กันยายน', 'ตุลาคม', 'พฤศจิกายน', 'ธันวาคม'
];

/**
 * Helper: Get current Thai time (UTC+7) details
 */
export function getThaiTime(date = new Date()) {
  const thaiDate = new Date(date.getTime() + 7 * 60 * 60 * 1000);
  const year = thaiDate.getUTCFullYear();
  const month = thaiDate.getUTCMonth(); // 0-11
  const day = thaiDate.getUTCDate();
  const hour = thaiDate.getUTCHours();
  const minute = thaiDate.getUTCMinutes();
  const monthName = THAI_MONTH_NAMES[month];
  const yearBE = year + 543;

  // Exact start of the current Thai month in UTC (00:00:00 Thai Time UTC+7)
  const startOfMonthUtcMs = Date.UTC(year, month, 1, 0, 0, 0) - 7 * 60 * 60 * 1000;
  const startOfMonthIso = new Date(startOfMonthUtcMs).toISOString();
  const monthKey = `${year}-${String(month + 1).padStart(2, '0')}`;

  return {
    thaiDate,
    year,
    month,
    day,
    hour,
    minute,
    monthName,
    yearBE,
    startOfMonthIso,
    monthKey,
    nowIso: date.toISOString()
  };
}

export function getPrevThaiMonthKey(thai) {
  const prevYear = thai.month === 0 ? thai.year - 1 : thai.year;
  const prevMonth = thai.month === 0 ? 11 : thai.month - 1;
  return `${prevYear}-${String(prevMonth + 1).padStart(2, '0')}`;
}

/**
 * Self-healing monthly reset:
 * 1. Snapshots monthly equipment usage_status (prev & current month) into dbo.equipment_monthly_status
 * 2. Resets monthly equipment status (PENDING, READY, NORMAL) when entering a new month
 * 3. Sends monthly reminder notifications (P2, P3, P4) once per month (idempotent)
 */
export async function checkAndRunMonthlyReset(options = {}) {
  const { force = false } = options;
  const thai = getThaiTime();
  const prevMonthKey = getPrevThaiMonthKey(thai);

  try {
    // Preserve previous month & initialize current month usage status snapshot if table exists
    try {
      await query(`
        INSERT INTO dbo.equipment_monthly_status (id, equipment_id, month_key, usage_status, updated_at)
        SELECT
          CONCAT(eq.id, '_', @prevMonthKey),
          eq.id,
          @prevMonthKey,
          COALESCE(NULLIF(eq.usage_status, ''), 'ACTIVE'),
          @now
        FROM dbo.equipment eq
        WHERE (eq.created_at IS NULL OR eq.created_at < @startOfMonth)
          AND NOT EXISTS (
            SELECT 1 FROM dbo.equipment_monthly_status ems
            WHERE ems.equipment_id = eq.id AND ems.month_key = @prevMonthKey
          );

        INSERT INTO dbo.equipment_monthly_status (id, equipment_id, month_key, usage_status, updated_at)
        SELECT
          CONCAT(eq.id, '_', @currMonthKey),
          eq.id,
          @currMonthKey,
          COALESCE(NULLIF(eq.usage_status, ''), 'ACTIVE'),
          @now
        FROM dbo.equipment eq
        WHERE NOT EXISTS (
          SELECT 1 FROM dbo.equipment_monthly_status ems
          WHERE ems.equipment_id = eq.id AND ems.month_key = @currMonthKey
        );
      `, {
        prevMonthKey,
        currMonthKey: thai.monthKey,
        startOfMonth: thai.startOfMonthIso,
        now: thai.nowIso
      });
    } catch (snapErr) {
      // Ignore if equipment_monthly_status table is not yet initialized
    }

    let updateQuery;
    const params = { now: thai.nowIso, startOfMonth: thai.startOfMonthIso };

    if (force) {
      updateQuery = `
        UPDATE dbo.equipment
        SET inspection_status = 'PENDING',
            ready_status = 'READY',
            defect_status = 'NORMAL',
            defect_notes = '',
            defect_photo = NULL,
            updated_at = @now
        WHERE usage_status = 'ACTIVE' OR usage_status IS NULL
      `;
    } else {
      updateQuery = `
        UPDATE dbo.equipment
        SET inspection_status = 'PENDING',
            ready_status = 'READY',
            defect_status = 'NORMAL',
            defect_notes = '',
            defect_photo = NULL,
            updated_at = @now
        WHERE (
            (latest_inspection_date IS NOT NULL AND latest_inspection_date < @startOfMonth)
            OR (latest_inspection_date IS NULL AND (updated_at IS NULL OR updated_at < @startOfMonth))
          )
          AND (
            inspection_status != 'PENDING' OR inspection_status IS NULL
            OR defect_status != 'NORMAL' OR defect_status IS NULL
            OR ready_status != 'READY' OR ready_status IS NULL
            OR (defect_notes IS NOT NULL AND defect_notes <> '')
            OR defect_photo IS NOT NULL
          )
      `;
    }

    const resetRes = await query(updateQuery, params);
    const resetCount = resetRes.rowsAffected?.[0] || 0;

    if (resetCount > 0 || force) {
      console.log(`🔄 [RESET] รีเซ็ตสถานะอุปกรณ์รอบเดือน ${thai.monthName} ${thai.yearBE} เป็น PENDING สำเร็จ: ${resetCount} รายการ`);
    }

    // Send notifications to supervisors and admins (P2, P3, P4) once per month
    const notifMsg = `เริ่มตรวจอุปกรณ์ดับเพลิงประจำรอบเดือน${thai.monthName} ${thai.yearBE} ได้แล้ว`;
    let notifsSent = 0;

    for (const role of ['P2', 'P3', 'P4']) {
      const notifId = force
        ? `notif_monthly_${thai.monthKey.replace('-', '_')}_${role}_${Date.now()}`
        : `notif_monthly_${thai.monthKey.replace('-', '_')}_${role}`;

      const insertNotifQuery = `
        IF NOT EXISTS (SELECT 1 FROM dbo.notifications WHERE id = @id)
        BEGIN
          INSERT INTO dbo.notifications (id, recipient_user_id, target_role, sender_name, title, message, type, is_read, created_at)
          VALUES (@id, NULL, @role, @sender, @title, @message, 'REMINDER', 0, @created_at);
        END
      `;

      const notifRes = await query(insertNotifQuery, {
        id: notifId,
        role,
        sender: 'ระบบอัตโนมัติ SHE',
        title: 'แจ้งเตือนรอบตรวจอุปกรณ์ประจำเดือน',
        message: notifMsg,
        created_at: thai.nowIso
      });

      if (notifRes.rowsAffected?.[0] > 0) {
        notifsSent++;
      }
    }

    if (notifsSent > 0) {
      console.log(`📢 [NOTIF] ส่งแจ้งเตือนรอบเดือน ${thai.monthName} ให้บทบาท P2, P3, P4 เรียบร้อยแล้ว (${notifsSent} รายการ)`);
    }

    return {
      success: true,
      month: thai.monthKey,
      monthName: thai.monthName,
      yearBE: thai.yearBE,
      resetCount,
      notificationsSent: notifsSent
    };
  } catch (err) {
    console.error('❌ [RESET] ข้อผิดพลาดในการตรวจสอบ/รีเซ็ตรอบประจำเดือน:', err.message);
    return { success: false, error: err.message, resetCount: 0 };
  }
}

/**
 * Backward compatibility alias for manual trigger
 */
export async function runMonthlyReset(force = false) {
  return checkAndRunMonthlyReset({ force: typeof force === 'boolean' ? force : true });
}

/**
 * Perform retention cleanup: Delete inspection records and photos older than 2 years
 * (Data and photos older than 2 years will be permanently purged from database and Azure Blob Storage)
 * @param {number} retentionYears - default 2 years
 */
export async function runRetentionCleanup(retentionYears = 2) {
  try {
    const now = new Date();
    const thaiDate = new Date(now.getTime() + 7 * 60 * 60 * 1000);
    const cutoffDateObj = new Date(thaiDate);
    cutoffDateObj.setFullYear(cutoffDateObj.getFullYear() - retentionYears);
    const cutoffDate = cutoffDateObj.toISOString();
    const cutoffDateStr = cutoffDate.split('T')[0];

    console.log(`🧹 [RETENTION] กำลังตรวจสอบและลบข้อมูลที่เก่ากว่า ${retentionYears} ปี (ก่อน ${cutoffDateStr})...`);

    let deletedPhotosCount = 0;

    // 1. Find and delete inspection photos older than 2 years
    try {
      const oldInspRes = await query(
        'SELECT id, inspection_photo, location_photo FROM dbo.inspections WHERE inspection_date < @cutoffDate',
        { cutoffDate }
      );
      const oldInspections = oldInspRes.recordset || [];
      for (const insp of oldInspections) {
        if (insp.inspection_photo) {
          await deleteAzureBlob(insp.inspection_photo);
          deletedPhotosCount++;
        }
        if (insp.location_photo) {
          await deleteAzureBlob(insp.location_photo);
          deletedPhotosCount++;
        }
      }
    } catch (photoErr) {
      console.warn('⚠️ ไม่สามารถลบรูปภาพประวัติการตรวจเก่าจาก Blob Storage:', photoErr.message);
    }

    // Delete inspection rows
    const resInsp = await query('DELETE FROM dbo.inspections WHERE inspection_date < @cutoffDate', { cutoffDate });
    const deletedInspections = resInsp.rowsAffected[0] || 0;

    // 2. Find and delete Safety Committee findings photos older than 2 years
    try {
      const oldFindingsRes = await query(
        'SELECT id, photo_url, after_photo_url FROM dbo.safety_findings WHERE created_at < @cutoffDate',
        { cutoffDate }
      );
      const oldFindings = oldFindingsRes.recordset || [];
      for (const f of oldFindings) {
        if (f.photo_url) {
          await deleteAzureBlob(f.photo_url);
          deletedPhotosCount++;
        }
        if (f.after_photo_url) {
          await deleteAzureBlob(f.after_photo_url);
          deletedPhotosCount++;
        }
      }
    } catch (findingPhotoErr) {
      console.warn('⚠️ ไม่สามารถลบรูปภาพ คปอ. เก่าจาก Blob Storage:', findingPhotoErr.message);
    }

    const resFindings = await query('DELETE FROM dbo.safety_findings WHERE created_at < @cutoffDate', { cutoffDate });
    const deletedFindings = resFindings.rowsAffected[0] || 0;

    const resPatrols = await query('DELETE FROM dbo.safety_patrols WHERE patrol_date < @cutoffDateStr', { cutoffDateStr });
    const deletedPatrols = resPatrols.rowsAffected[0] || 0;

    console.log(`✅ [RETENTION] ล้างข้อมูลเก่ากว่า ${retentionYears} ปี สำเร็จ: ลบประวัติตรวจ ${deletedInspections} แถว, ลบผล คปอ. ${deletedFindings} แถว, ลบรอบ คปอ. ${deletedPatrols} แถว, ลบไฟล์รูปภาพ ${deletedPhotosCount} ไฟล์`);

    return {
      success: true,
      cutoff_date: cutoffDate,
      deleted_inspections: deletedInspections,
      deleted_findings: deletedFindings,
      deleted_patrols: deletedPatrols,
      deleted_photos: deletedPhotosCount
    };
  } catch (err) {
    console.error('❌ [RETENTION] ข้อผิดพลาดในการลบข้อมูลเก่า 2 ปี:', err.message);
    return { success: false, error: err.message };
  }
}

export async function runYearlyCleanup() {
  return runRetentionCleanup(2);
}

/**
 * Auto-close any safety patrol rounds whose scheduled end_time or extended_until has passed
 */
export async function runAutoCloseSafetyPatrols() {
  try {
    const now = new Date();
    const nowIso = now.toISOString();
    const dateStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
    const timeStr = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Bangkok', hour: '2-digit', minute: '2-digit', hour12: false }).format(now);

    const result = await query(`
      UPDATE dbo.safety_patrols
      SET status = 'CLOSED', updated_at = @nowIso
      WHERE status = 'OPEN'
        AND (
          (extended_until IS NOT NULL AND extended_until <= @nowIso)
          OR
          (extended_until IS NULL AND (patrol_date < @dateStr OR (patrol_date = @dateStr AND end_time <= @timeStr)))
        )
    `, { nowIso, dateStr, timeStr });

    if (result.rowsAffected && result.rowsAffected[0] > 0) {
      console.log(`🔒 [CRON] ปิดรอบเดินตรวจ คปอ. ที่หมดเวลาเรียบร้อยแล้ว: ${result.rowsAffected[0]} รายการ`);
    }
  } catch (err) {
    // Table might not exist yet during startup or transient DB issue
  }
}

/**
 * Initialize cron scheduled triggers
 * 1. Self-Healing Monthly Reset: Run/check hourly and on server boot / on request
 * 2. 2-Year Retention Purge: Runs at 02:00 on the 1st day of every month
 * (Auto-close Safety Committee patrol rounds runs on-demand when users view or access the patrol endpoints,
 * avoiding continuous 30-second database polling to allow Azure SQL Serverless Auto-Pause to save vCore credits)
 */
export function startScheduler() {
  // Check hourly. checkAndRunMonthlyReset is idempotent and ensures that equipment status is always
  // in sync with the current month, even if the Azure App Service was sleeping on the 1st at 00:00.
  cron.schedule('0 * * * *', async () => {
    try {
      await checkAndRunMonthlyReset();

      const thai = getThaiTime();
      // 02:00 Thai Time on 1st of month -> Run 2-year retention cleanup
      if (thai.day === 1 && thai.hour === 2) {
        await runRetentionCleanup(2);
      }
    } catch (err) {
      console.error('❌ [CRON] เกิดข้อผิดพลาดใน Scheduler:', err.message);
    }
  });

  console.log('⏰ ระบบ Scheduler (Self-Healing Monthly Reset & 2-Year Purge) พร้อมทำงาน (On-demand closing เปิดใช้งานแล้ว)');
}
