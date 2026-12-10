import express from 'express';
import cors from 'cors';
import multer from 'multer';
import compression from 'compression';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { query, initSchema } from './db.js';
import {
  startScheduler,
  runMonthlyReset,
  checkAndRunMonthlyReset,
  getThaiTime,
  runYearlyCleanup,
  runRetentionCleanup,
  runAutoCloseSafetyPatrols
} from './scheduler.js';
import {
  uploadImageToAzureBlob,
  getAzureBlobStream,
  deleteAzureBlob,
  isBlobStorageConfigured,
  getStorageInfo
} from './blobStorage.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 8787;

/**
 * High-performance In-Memory Cache with TTL & Pattern Invalidation
 * Dramatically reduces Azure SQL Database vCore consumption and DTU usage
 */
class MemoryCache {
  constructor() {
    this.cache = new Map();
  }

  get(key) {
    const item = this.cache.get(key);
    if (!item) return null;
    if (Date.now() > item.expiresAt) {
      this.cache.delete(key);
      return null;
    }
    return item.data;
  }

  set(key, data, ttlSeconds = 30) {
    this.cache.set(key, {
      data,
      expiresAt: Date.now() + ttlSeconds * 1000
    });
  }

  invalidate(prefix) {
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) {
        this.cache.delete(key);
      }
    }
  }

  clear() {
    this.cache.clear();
  }
}

export const apiCache = new MemoryCache();

/**
 * Helper: Insert notification into database
 */
async function insertNotification({ id, recipient_user_id, target_role, sender_name, title, message, type = 'SYSTEM', created_at }) {
  const cleanTitle = (title || '').trim();
  const cleanRecipient = recipient_user_id || null;
  const cleanTargetRole = target_role || null;
  const now = created_at || new Date().toISOString();

  // Guard against duplicate insertion within 90 seconds for same recipient/role and title
  try {
    const recentRes = await query(`
      SELECT TOP 30 id, recipient_user_id, target_role, title, message, created_at
      FROM dbo.notifications
      ORDER BY created_at DESC
    `);
    const recentList = recentRes.recordset || [];
    const nowDate = new Date(now).getTime();

    const dup = recentList.find((r) => {
      const rTime = new Date(r.created_at).getTime();
      const isTimeClose = Math.abs(nowDate - rTime) < 90000;
      if (!isTimeClose) return false;

      const sameRecipient = (r.recipient_user_id || '') === (cleanRecipient || '');
      const sameRole = (r.target_role || '') === (cleanTargetRole || '');

      const rTitle = (r.title || '').trim();
      const sameTitle =
        rTitle === cleanTitle ||
        (rTitle.length > 6 && cleanTitle.length > 6 && (rTitle.includes(cleanTitle) || cleanTitle.includes(rTitle)));

      return (sameRecipient || sameRole) && sameTitle;
    });

    if (dup) {
      console.log(`ℹ️ ตรวจพบแจ้งเตือนซ้ำในระยะเวลา 90 วิ: "${cleanTitle}" (ข้ามการบันทึกซ้ำ ID: ${dup.id})`);
      return dup.id;
    }
  } catch (checkErr) {
    // If check fails, continue to insert normally
  }

  const notifId = id || `notif_${Date.now()}`;
  await query(`
    INSERT INTO dbo.notifications (id, recipient_user_id, target_role, sender_name, title, message, type, is_read, created_at)
    VALUES (@id, @recipient_user_id, @target_role, @sender_name, @title, @message, @type, 0, @created_at)
  `, {
    id: notifId,
    recipient_user_id: cleanRecipient,
    target_role: cleanTargetRole,
    sender_name: sender_name || 'SHE System',
    title: cleanTitle,
    message: message || '',
    type: type || 'SYSTEM',
    created_at: now
  });

  apiCache.invalidate('notif_');
  return notifId;
}

// Uploads directory for image files (local fallback/cache)
const uploadsDir = path.join(__dirname, '..', 'uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

// Multer memory storage configuration (allows direct streaming to Azure Blob Storage)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 } // 50MB max limit
});

// Middleware
app.use(cors());
app.use(compression());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Request logging
app.use((req, res, next) => {
  if (req.path !== '/api/health') {
    console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
  }
  next();
});

// ==========================================
// 0. Root & Health Check Endpoints
// ==========================================
const distDir = fs.existsSync(path.join(__dirname, '..', 'dist'))
  ? path.join(__dirname, '..', 'dist')
  : path.join(__dirname, '..', 'build');

if (fs.existsSync(distDir)) {
  app.use(express.static(distDir, {
    maxAge: '1d',
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('sw.js')) {
        res.setHeader('Service-Worker-Allowed', '/');
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      } else if (filePath.endsWith('index.html')) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      } else if (filePath.includes(path.sep + 'assets' + path.sep) || filePath.includes('/assets/')) {
        // Static JS/CSS with content hashes can be aggressively cached for 1 year
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      } else if (filePath.endsWith('manifest.json') || filePath.endsWith('manifest.webmanifest')) {
        res.setHeader('Content-Type', 'application/manifest+json');
        res.setHeader('Cache-Control', 'public, max-age=3600');
      }
    }
  }));
}

app.get('/', (req, res) => {
  // If frontend build exists, express.static already serves index.html above.
  // Otherwise, return friendly API landing page
  res.send(`
    <!DOCTYPE html>
    <html lang="th">
    <head>
      <meta charset="UTF-8">
      <title>SHE System - Azure API Service</title>
      <style>
        body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #f8fafc; padding: 40px; margin: 0; }
        .card { max-width: 650px; margin: 0 auto; background: #1e293b; border-radius: 12px; padding: 32px; box-shadow: 0 10px 25px rgba(0,0,0,0.5); border: 1px solid #334155; }
        h1 { color: #38bdf8; margin-top: 0; font-size: 24px; display: flex; align-items: center; gap: 10px; }
        .badge { background: #059669; color: white; padding: 4px 10px; border-radius: 20px; font-size: 13px; font-weight: normal; }
        .item { margin-bottom: 16px; padding: 12px; background: #0f172a; border-radius: 8px; border-left: 4px solid #38bdf8; font-size: 14px; }
        .item b { color: #94a3b8; display: block; margin-bottom: 4px; font-size: 12px; text-transform: uppercase; }
        .links a { display: inline-block; margin-right: 12px; margin-top: 8px; color: #38bdf8; text-decoration: none; padding: 6px 12px; background: #334155; border-radius: 6px; font-size: 13px; }
        .links a:hover { background: #475569; }
      </style>
    </head>
    <body>
      <div class="card">
        <h1>🚀 SHE System API Service <span class="badge">Online</span></h1>
        <p style="color: #94a3b8; line-height: 1.6;">โปรเจกต์นี้เป็น <b>REST API Backend</b> สำหรับเชื่อมต่อ Microsoft Azure Portal</p>
        
        <div class="item">
          <b>ฐานข้อมูล (Database)</b>
          Microsoft Azure SQL Database: <code>${process.env.AZURE_SQL_DATABASE || 'shedatabase'}</code> (<code>${process.env.AZURE_SQL_SERVER || 'halls.database.windows.net'}</code>)
        </div>
        
        <div class="item">
          <b>ที่เก็บรูปภาพ (Blob Storage)</b>
          Microsoft Azure Blob Storage: <code>${process.env.AZURE_STORAGE_CONTAINER_NAME || 'picshesystem'}</code>
        </div>
        
        <div class="item">
          <b>หมายเหตุเรื่องหน้าเว็บ (Frontend)</b>
          โค้ดหน้าเว็บ React UI อยู่ที่โฟลเดอร์ <code>shesystem</code> หรือสามารถนำไฟล์ Build มาวางในโฟลเดอร์ <code>dist/</code> ของโปรเจกต์นี้เพื่อเปิดหน้าเว็บได้ทันที
        </div>

        <div class="links">
          <b style="color: #94a3b8; display: block; margin-top: 16px;">Quick API Links:</b>
          <a href="/api/health" target="_blank">📡 /api/health (ตรวจสถานะ)</a>
          <a href="/api/equipment" target="_blank">🧯 /api/equipment</a>
          <a href="/api/departments" target="_blank">🏢 /api/departments</a>
          <a href="/api/users" target="_blank">👥 /api/users</a>
        </div>
      </div>
    </body>
    </html>
  `);
});

app.get('/api/health', async (req, res) => {
  const storageInfo = getStorageInfo();
  try {
    const shouldCheckDb = req.query.db === '1' || req.query.checkDb === 'true';
    let isDbAlive = null;
    if (shouldCheckDb) {
      const testResult = await query('SELECT 1 as is_alive');
      isDbAlive = Boolean(testResult.recordset && testResult.recordset[0]?.is_alive === 1);
    }
    res.json({
      status: 'ok',
      service: 'shesystem-azure-sql-api',
      database: {
        type: 'Microsoft Azure SQL Database',
        server: process.env.AZURE_SQL_SERVER || 'halls.database.windows.net',
        name: process.env.AZURE_SQL_DATABASE || 'shedatabase',
        db_alive: shouldCheckDb ? isDbAlive : 'idle_or_paused (use ?db=1 to probe)'
      },
      storage: storageInfo,
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    res.status(500).json({
      status: 'error',
      service: 'shesystem-azure-sql-api',
      database: {
        type: 'Microsoft Azure SQL Database',
        server: process.env.AZURE_SQL_SERVER || 'halls.database.windows.net',
        name: process.env.AZURE_SQL_DATABASE || 'shedatabase',
        db_alive: false
      },
      storage: storageInfo,
      error: err.message
    });
  }
});

// ==========================================
// 1. Departments Management Endpoints
// ==========================================
app.get('/api/departments', async (req, res) => {
  try {
    const cached = apiCache.get('departments');
    if (cached) return res.json(cached);

    const result = await query('SELECT id, name, created_at FROM dbo.departments ORDER BY created_at ASC');
    const responseData = { departments: result.recordset || [] };
    apiCache.set('departments', responseData, 600); // 10 minutes cache
    res.json(responseData);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/departments', async (req, res) => {
  try {
    const { name } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ error: 'กรุณากรอกชื่อแผนก' });
    }
    const id = `dept_${Date.now()}`;
    const now = new Date().toISOString();
    await query(
      'INSERT INTO dbo.departments (id, name, created_at) VALUES (@id, @name, @created_at)',
      { id, name: name.trim(), created_at: now }
    );
    apiCache.invalidate('departments');
    res.json({ success: true, department: { id, name: name.trim(), created_at: now } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/departments/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { name, oldName } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ error: 'กรุณากรอกชื่อแผนก' });
    }
    const newName = name.trim();

    // 1. Get previous name if not explicitly provided
    let prevName = oldName ? oldName.trim() : null;
    if (!prevName) {
      const currentDept = await query('SELECT name FROM dbo.departments WHERE id = @id', { id });
      prevName = currentDept.recordset?.[0]?.name;
    }

    // 2. Update department name
    await query('UPDATE dbo.departments SET name = @name WHERE id = @id', { name: newName, id });

    // 3. Cascade update to all users and safety findings having the previous department name
    if (prevName && prevName !== newName) {
      const now = new Date().toISOString();
      await query(
        'UPDATE dbo.users SET department = @newName, updated_at = @now WHERE department = @prevName',
        { newName, prevName, now }
      );
      await query(
        'UPDATE dbo.safety_findings SET reporter_department = @newName WHERE reporter_department = @prevName',
        { newName, prevName }
      );
    }

    apiCache.invalidate('departments');
    apiCache.invalidate('users');
    res.json({ success: true, updatedDepartment: newName, previousName: prevName });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/departments/migrate', async (req, res) => {
  try {
    const { fromDepartment, toDepartment } = req.body;
    if (!fromDepartment || !toDepartment) {
      return res.status(400).json({ error: 'กรุณาระบุแผนกต้นทางและแผนกปลายทาง' });
    }
    const fromName = fromDepartment.trim();
    const toName = toDepartment.trim();
    const now = new Date().toISOString();

    const userRes = await query(
      'UPDATE dbo.users SET department = @toName, updated_at = @now WHERE department = @fromName',
      { toName, fromName, now }
    );
    await query(
      'UPDATE dbo.safety_findings SET reporter_department = @toName WHERE reporter_department = @fromName',
      { toName, fromName }
    );

    apiCache.invalidate('departments');
    apiCache.invalidate('users');
    res.json({ success: true, updatedCount: userRes.rowsAffected?.[0] || 0 });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/departments/:id', async (req, res) => {
  try {
    const { id } = req.params;
    await query('DELETE FROM dbo.departments WHERE id = @id', { id });
    apiCache.invalidate('departments');
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 2. Positions Management Endpoints
// ==========================================
app.get('/api/positions', async (req, res) => {
  try {
    const { department } = req.query;
    const cacheKey = `positions_${department || 'all'}`;
    const cached = apiCache.get(cacheKey);
    if (cached) return res.json(cached);

    let queryText = 'SELECT id, name, default_role, department, created_at FROM dbo.positions';
    const params = {};
    if (department && department !== 'ALL' && department !== 'ทั้งหมด') {
      queryText += ' WHERE LOWER(LTRIM(RTRIM(department))) = LOWER(LTRIM(RTRIM(@department)))';
      params.department = department;
    }
    queryText += ' ORDER BY created_at ASC';
    const result = await query(queryText, params);
    const responseData = { positions: result.recordset || [] };
    apiCache.set(cacheKey, responseData, 600); // 10 minutes cache
    res.json(responseData);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/positions', async (req, res) => {
  try {
    const { name, default_role, department } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ error: 'กรุณากรอกชื่อระดับ / ตำแหน่ง' });
    }
    const trimmedName = name.trim();
    if (trimmedName === 'Development' || default_role === 'P4' || trimmedName.includes('ผู้จัดการระบบ')) {
      return res.status(403).json({ error: 'ไม่สามารถสร้างตำแหน่ง Development หรือสิทธิ์ P4 เพิ่มเติมได้' });
    }
    const id = `pos_${Date.now()}`;
    const now = new Date().toISOString();
    const role = default_role || 'P1';
    const dept = department ? department.trim() : null;
    await query(
      'INSERT INTO dbo.positions (id, name, default_role, department, created_at) VALUES (@id, @name, @default_role, @dept, @created_at)',
      { id, name: trimmedName, default_role: role, dept, created_at: now }
    );
    apiCache.invalidate('positions');
    res.json({ success: true, position: { id, name: trimmedName, default_role: role, department: dept, created_at: now } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/positions/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { name, default_role, department, oldName } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ error: 'กรุณากรอกชื่อระดับ / ตำแหน่ง' });
    }
    const newName = name.trim();

    // Check if target position is Development or P4 system position
    const currentPos = await query('SELECT name, default_role, department FROM dbo.positions WHERE id = @id', { id });
    const existingPos = currentPos.recordset?.[0];
    if (existingPos && (existingPos.name === 'Development' || existingPos.default_role === 'P4' || existingPos.name.includes('ผู้จัดการระบบ'))) {
      return res.status(403).json({ error: 'ไม่สามารถแก้ไขตำแหน่ง Development (สิทธิ์ P4 ของ Super Admin) ได้' });
    }

    // 1. Get previous name if not explicitly provided
    let prevName = oldName ? oldName.trim() : existingPos?.name;
    const dept = department !== undefined ? (department ? department.trim() : null) : (existingPos?.department || null);

    // 2. Update position
    await query(
      'UPDATE dbo.positions SET name = @name, default_role = @default_role, department = @dept WHERE id = @id',
      { name: newName, default_role: default_role || 'P1', dept, id }
    );

    // 3. Cascade update to all users having the previous position name
    if (prevName && prevName !== newName) {
      const now = new Date().toISOString();
      await query(
        'UPDATE dbo.users SET position = @newName, updated_at = @now WHERE position = @prevName',
        { newName, prevName, now }
      );
    }

    apiCache.invalidate('positions');
    apiCache.invalidate('users');
    res.json({ success: true, updatedPosition: newName, previousName: prevName, department: dept });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/positions/migrate', async (req, res) => {
  try {
    const { fromPosition, toPosition } = req.body;
    if (!fromPosition || !toPosition) {
      return res.status(400).json({ error: 'กรุณาระบุตำแหน่งต้นทางและตำแหน่งปลายทาง' });
    }
    const fromName = fromPosition.trim();
    const toName = toPosition.trim();
    const now = new Date().toISOString();

    const userRes = await query(
      'UPDATE dbo.users SET position = @toName, updated_at = @now WHERE position = @fromName',
      { toName, fromName, now }
    );

    apiCache.invalidate('positions');
    apiCache.invalidate('users');
    res.json({ success: true, updatedCount: userRes.rowsAffected?.[0] || 0 });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/positions/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const currentPos = await query('SELECT name, default_role FROM dbo.positions WHERE id = @id', { id });
    const existingPos = currentPos.recordset?.[0];
    if (existingPos && (existingPos.name === 'Development' || existingPos.default_role === 'P4' || existingPos.name.includes('ผู้จัดการระบบ'))) {
      return res.status(403).json({ error: 'ไม่สามารถลบตำแหน่ง Development (สิทธิ์ P4 ของ Super Admin) ได้' });
    }

    await query('DELETE FROM dbo.positions WHERE id = @id', { id });
    apiCache.invalidate('positions');
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 3. Authentication & Users
// ==========================================
app.post('/api/auth/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    const cleanUsername = (username || '').trim();

    const result = await query(
      'SELECT TOP 1 * FROM dbo.users WHERE LOWER(LTRIM(RTRIM(username))) = LOWER(@username)',
      { username: cleanUsername }
    );
    const user = result.recordset?.[0];

    if (!user) {
      return res.status(404).json({ error: 'ไม่พบชื่อผู้ใช้งานนี้ในระบบ' });
    }

    if (user.password !== password) {
      return res.status(401).json({ error: 'รหัสผ่านไม่ถูกต้อง' });
    }

    if (user.status === 'pending') {
      return res.status(403).json({ error: 'บัญชีของคุณอยู่ระหว่างรอแอดมินอนุมัติ' });
    }

    if (user.status === 'rejected') {
      return res.status(403).json({ error: 'บัญชีของคุณไม่ได้รับการอนุมัติการใช้งาน' });
    }

    const sanitizedUser = {
      ...user,
      is_safety_committee: Boolean(user.is_safety_committee)
    };

    res.json({ user: sanitizedUser });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/register', async (req, res) => {
  try {
    const { username, password, full_name, email, department, position } = req.body;
    const cleanUsername = (username || '').trim();

    const existingResult = await query(
      'SELECT TOP 1 id FROM dbo.users WHERE LOWER(LTRIM(RTRIM(username))) = LOWER(@username)',
      { username: cleanUsername }
    );
    if (existingResult.recordset?.length > 0) {
      return res.status(400).json({ error: 'ชื่อผู้ใช้นี้ถูกใช้งานแล้ว' });
    }

    const role = 'P1';
    const userPosition = (position && position.trim()) ? position.trim() : 'พนักงาน';
    const id = `u_${Date.now()}`;
    const now = new Date().toISOString();
    const displayName = (full_name && full_name.trim()) ? full_name.trim() : cleanUsername;
    const userEmail = (email && email.trim()) ? email.trim() : null;

    await query(`
      INSERT INTO dbo.users (id, username, password, full_name, email, department, position, role, status, is_safety_committee, created_at, updated_at)
      VALUES (@id, @username, @password, @full_name, @email, @department, @position, @role, 'pending', 0, @created_at, @updated_at)
    `, {
      id,
      username: cleanUsername,
      password: password || '123456',
      full_name: displayName,
      email: userEmail,
      department: department || '',
      position: userPosition,
      role,
      created_at: now,
      updated_at: now
    });

    // Notify admin
    await insertNotification({
      target_role: 'P3',
      sender_name: 'ระบบสมัครสมาชิก',
      title: 'มีสมาชิกรอการอนุมัติ',
      message: `ผู้ใช้ ${displayName} (${department || ''} - ${userPosition}) สมัครสมาชิกเข้าสู่ระบบ รอการอนุมัติ`,
      type: 'SYSTEM',
      created_at: now
    });

    apiCache.invalidate('users');
    res.json({ success: true, message: 'สมัครสมาชิกสำเร็จ รอแอดมินอนุมัติ' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/forgot-password', async (req, res) => {
  try {
    const { username } = req.body;
    const cleanUsername = (username || '').trim();
    const now = new Date().toISOString();

    const userResult = await query(
      'SELECT TOP 1 id, username, department FROM dbo.users WHERE LOWER(LTRIM(RTRIM(username))) = LOWER(@username)',
      { username: cleanUsername }
    );
    const user = userResult.recordset?.[0];

    if (!user) {
      return res.status(404).json({ error: 'ไม่พบชื่อผู้ใช้งานนี้ในระบบ' });
    }

    const resetId = `rst_${Date.now()}`;
    await query(
      'INSERT INTO dbo.password_resets (id, username, status, requested_at) VALUES (@id, @username, \'PENDING\', @requested_at)',
      { id: resetId, username: user.username, requested_at: now }
    );

    // Notify admin
    await insertNotification({
      target_role: 'P3',
      sender_name: user.username,
      title: 'คำขอรีเซ็ทรหัสผ่าน',
      message: `ผู้ใช้ ${user.username} ขอรีเซ็ทรหัสผ่าน กรุณาตรวจสอบและดำเนินการ`,
      type: 'PASSWORD_RESET',
      created_at: now
    });

    res.json({ success: true, message: 'ส่งคำขอรีเซ็ทรหัสผ่านไปยังแอดมินเรียบร้อยแล้ว' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 4. User Management Endpoints
// ==========================================
app.get('/api/users', async (req, res) => {
  try {
    const cached = apiCache.get('users');
    if (cached) return res.json(cached);

    const result = await query(`
      SELECT id, username, password, full_name, pending_full_name, email, department, position, role,
             status, is_safety_committee, responsible_area, avatar_url, created_at, updated_at
      FROM dbo.users
      ORDER BY created_at DESC
    `);
    const users = (result.recordset || []).map((u) => ({
      ...u,
      is_safety_committee: Boolean(u.is_safety_committee)
    }));
    const responseData = { users };
    apiCache.set('users', responseData, 30); // 30 seconds cache
    res.json(responseData);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/users', async (req, res) => {
  try {
    const data = req.body;
    if (data.position === 'Development' || data.role === 'P4' || (data.position && data.position.includes('ผู้จัดการระบบ'))) {
      return res.status(403).json({ error: 'ไม่สามารถเพิ่มสมาชิกในตำแหน่ง Development หรือสิทธิ์ P4 ได้' });
    }
    const id = `u_${Date.now()}`;
    const now = new Date().toISOString();

    await query(`
      INSERT INTO dbo.users (id, username, password, full_name, email, department, position, role, status, is_safety_committee, responsible_area, avatar_url, created_at, updated_at)
      VALUES (@id, @username, @password, @full_name, @email, @department, @position, @role, 'approved', @is_safety_committee, @responsible_area, @avatar_url, @created_at, @updated_at)
    `, {
      id,
      username: data.username,
      password: data.password || '123456',
      full_name: data.full_name || data.username,
      email: data.email ? data.email.trim() : null,
      department: data.department || '',
      position: data.position || '',
      role: data.role || 'P1',
      is_safety_committee: data.is_safety_committee ? 1 : 0,
      responsible_area: data.responsible_area ? data.responsible_area.trim() : null,
      avatar_url: data.avatar_url || '',
      created_at: now,
      updated_at: now
    });

    apiCache.invalidate('users');
    res.json({ success: true, id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/users/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const data = req.body;
    const now = new Date().toISOString();

    const hasResponsibleArea = data.responsible_area !== undefined ? 1 : 0;
    const responsibleAreaVal = data.responsible_area ? data.responsible_area.trim() : null;

    await query(`
      UPDATE dbo.users SET
        full_name = COALESCE(@full_name, full_name),
        email = COALESCE(@email, email),
        department = COALESCE(@department, department),
        position = COALESCE(@position, position),
        role = COALESCE(@role, role),
        status = COALESCE(@status, status),
        is_safety_committee = COALESCE(@is_safety_committee, is_safety_committee),
        responsible_area = CASE WHEN @has_responsible_area = 1 THEN @responsible_area ELSE responsible_area END,
        password = COALESCE(@password, password),
        avatar_url = COALESCE(@avatar_url, avatar_url),
        updated_at = @updated_at
      WHERE id = @id OR (@username IS NOT NULL AND LOWER(LTRIM(RTRIM(username))) = LOWER(LTRIM(RTRIM(@username))))
    `, {
      full_name: data.full_name || null,
      email: data.email !== undefined ? (data.email ? data.email.trim() : null) : null,
      department: data.department || null,
      position: data.position || null,
      role: data.role || null,
      status: data.status || null,
      is_safety_committee: data.is_safety_committee !== undefined ? (data.is_safety_committee ? 1 : 0) : null,
      has_responsible_area: hasResponsibleArea,
      responsible_area: responsibleAreaVal,
      password: data.password || null,
      avatar_url: data.avatar_url || null,
      username: data.username || null,
      updated_at: now,
      id
    });

    apiCache.invalidate('users');
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Appoint or Revoke คปอ Status
app.put('/api/users/:id/safety-committee', async (req, res) => {
  try {
    const { id } = req.params;
    const { is_safety_committee, admin_name } = req.body;
    const now = new Date().toISOString();
    const isCommittee = is_safety_committee ? 1 : 0;

    await query('UPDATE dbo.users SET is_safety_committee = @isCommittee, updated_at = @now WHERE id = @id', {
      isCommittee,
      now,
      id
    });

    const title = is_safety_committee ? 'คุณได้รับการแต่งตั้งเป็นคณะกรรมการ คปอ.' : 'แจ้งปรับสถานะคณะกรรมการ คปอ.';
    const message = is_safety_committee
      ? `คุณได้รับการแต่งตั้งให้เป็น คณะกรรมการความปลอดภัย อาชีวอนามัย และสภาพแวดล้อมในการทำงาน (คปอ.) โดย ${admin_name || 'แอดมิน'}`
      : `คุณพ้นจากสถานะ คณะกรรมการความปลอดภัย (คปอ.) เรียบร้อยแล้ว`;

    await insertNotification({
      recipient_user_id: id,
      sender_name: admin_name || 'แอดมิน',
      title,
      message,
      type: 'SYSTEM',
      created_at: now
    });

    apiCache.invalidate('users');
    res.json({ success: true, is_safety_committee: Boolean(is_safety_committee) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/users/:id/approve', async (req, res) => {
  try {
    const { id } = req.params;
    const { approved } = req.body;
    const status = approved ? 'approved' : 'rejected';
    const now = new Date().toISOString();

    await query('UPDATE dbo.users SET status = @status, updated_at = @now WHERE id = @id', {
      status,
      now,
      id
    });

    await insertNotification({
      recipient_user_id: id,
      sender_name: 'แอดมิน',
      title: approved ? 'บัญชีของคุณได้รับการอนุมัติแล้ว' : 'บัญชีของคุณไม่ได้รับการอนุมัติ',
      message: approved ? 'คุณสามารถเข้าสู่ระบบและเริ่มใช้งาน SHE System ได้ทันที' : 'ขออภัย บัญชีของคุณไม่ได้รับการอนุมัติการใช้งาน',
      type: 'SYSTEM',
      created_at: now
    });

    apiCache.invalidate('users');
    res.json({ success: true, status });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/users/:id/reset-password', async (req, res) => {
  try {
    const { id } = req.params;
    const now = new Date().toISOString();
    await query('UPDATE dbo.users SET password = \'0000\', updated_at = @now WHERE id = @id', { now, id });
    apiCache.invalidate('users');
    res.json({ success: true, message: 'รีเซ็ทรหัสผ่านเป็น 0000 เรียบร้อยแล้ว' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/users/:id/change-password', async (req, res) => {
  try {
    const { id } = req.params;
    const { newPassword } = req.body;
    const now = new Date().toISOString();
    await query('UPDATE dbo.users SET password = @newPassword, updated_at = @now WHERE id = @id', {
      newPassword,
      now,
      id
    });
    apiCache.invalidate('users');
    res.json({ success: true, message: 'เปลี่ยนรหัสผ่านเรียบร้อยแล้ว' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Request Name Change
app.post('/api/users/:id/request-name-change', async (req, res) => {
  try {
    const { id } = req.params;
    const { new_full_name } = req.body;
    const now = new Date().toISOString();

    if (!new_full_name || !new_full_name.trim()) {
      return res.status(400).json({ error: 'กรุณากรอกชื่อ-นามสกุลใหม่' });
    }

    const cleanName = new_full_name.trim();
    const userRes = await query('SELECT TOP 1 id, username, full_name, department FROM dbo.users WHERE id = @id', { id });
    const user = userRes.recordset?.[0];
    if (!user) {
      return res.status(404).json({ error: 'ไม่พบผู้ใช้งาน' });
    }

    await query('UPDATE dbo.users SET pending_full_name = @cleanName, updated_at = @now WHERE id = @id', {
      cleanName,
      now,
      id
    });

    await insertNotification({
      target_role: 'P3',
      sender_name: 'ระบบเปลี่ยนชื่อ-นามสกุล',
      title: 'มีคำขออนุมัติเปลี่ยนชื่อ-นามสกุล',
      message: `ผู้ใช้ ${user.full_name || user.username} (${user.department}) ขอเปลี่ยนชื่อเป็น "${cleanName}" กรุณาตรวจสอบและอนุมัติในหน้าจัดการสมาชิก`,
      type: 'SYSTEM',
      created_at: now
    });

    apiCache.invalidate('users');
    res.json({ success: true, pending_full_name: cleanName });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Approve Name Change
app.post('/api/users/:id/approve-name-change', async (req, res) => {
  try {
    const { id } = req.params;
    const { approve, admin_name } = req.body;
    const now = new Date().toISOString();

    const userRes = await query('SELECT TOP 1 id, username, full_name, pending_full_name FROM dbo.users WHERE id = @id', { id });
    const user = userRes.recordset?.[0];
    if (!user) {
      return res.status(404).json({ error: 'ไม่พบผู้ใช้งาน' });
    }

    const targetPendingName = user.pending_full_name;
    if (!targetPendingName) {
      return res.status(400).json({ error: 'ไม่มีคำขอเปลี่ยนชื่อที่ค้างอยู่' });
    }

    if (approve) {
      await query('UPDATE dbo.users SET full_name = @targetPendingName, pending_full_name = NULL, updated_at = @now WHERE id = @id', {
        targetPendingName,
        now,
        id
      });
    } else {
      await query('UPDATE dbo.users SET pending_full_name = NULL, updated_at = @now WHERE id = @id', { now, id });
    }

    await insertNotification({
      recipient_user_id: id,
      sender_name: admin_name || 'แอดมิน',
      title: approve ? 'คำขอเปลี่ยนชื่อได้รับการอนุมัติแล้ว' : 'คำขอเปลี่ยนชื่อไม่ได้รับการอนุมัติ',
      message: approve
        ? `แอดมินได้อนุมัติการเปลี่ยนชื่อของคุณเป็น "${targetPendingName}" เรียบร้อยแล้ว`
        : `ขออภัย คำขอเปลี่ยนชื่อเป็น "${targetPendingName}" ไม่ได้รับการอนุมัติจากแอดมิน`,
      type: 'SYSTEM',
      created_at: now
    });

    apiCache.invalidate('users');
    res.json({ success: true, approved: Boolean(approve), new_full_name: approve ? targetPendingName : user.full_name });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/users/:id', async (req, res) => {
  try {
    const { id } = req.params;
    await query('DELETE FROM dbo.users WHERE id = @id', { id });
    apiCache.invalidate('users');
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 5. Equipment Management Endpoints
// ==========================================
async function requireP3OrAbove(req, res) {
  const userId = req.headers['x-user-id'] || req.body?.user_id || req.body?.cleared_by_id || null;
  if (!userId) {
    res.status(403).json({ error: 'ไม่มีสิทธิ์ดำเนินการ (เฉพาะสิทธิ์ P3 ขึ้นไปเท่านั้น)' });
    return null;
  }
  const userRes = await query(
    'SELECT TOP 1 id, username, full_name, role, status FROM dbo.users WHERE id = @userId',
    { userId: String(userId) }
  );
  const actor = userRes.recordset?.[0];
  if (!actor || actor.status !== 'approved' || (actor.role !== 'P3' && actor.role !== 'P4')) {
    res.status(403).json({ error: 'ฟังก์ชันนี้สงวนไว้สำหรับผู้ใช้สิทธิ์ P3 ขึ้นไปเท่านั้น' });
    return null;
  }
  return actor;
}

let monthlyStatusTableReady = false;
async function ensureEquipmentMonthlyTable() {
  if (monthlyStatusTableReady) return;
  try {
    await query(`
      IF OBJECT_ID('dbo.equipment_monthly_status', 'U') IS NULL
      BEGIN
        CREATE TABLE dbo.equipment_monthly_status (
          id VARCHAR(120) NOT NULL PRIMARY KEY,
          equipment_id VARCHAR(50) NOT NULL,
          month_key VARCHAR(7) NOT NULL,
          usage_status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
          updated_by_id VARCHAR(50) NULL,
          updated_by_name NVARCHAR(255) NULL,
          updated_at NVARCHAR(50) NOT NULL
        );
      END;
      IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_equip_monthly_month_eq' AND object_id = OBJECT_ID('dbo.equipment_monthly_status'))
      BEGIN
        CREATE UNIQUE INDEX idx_equip_monthly_month_eq ON dbo.equipment_monthly_status (month_key, equipment_id);
      END;
    `);
    monthlyStatusTableReady = true;
  } catch (err) {
    // Allow fallback retry later if DB temporarily unavailable
  }
}

function getThaiMonthKeyFromStr(dateStr) {
  if (!dateStr) return null;
  const d = new Date(dateStr);
  if (isNaN(d.getTime())) return null;
  return getThaiTime(d).monthKey;
}

function getMonthBoundsUtcIso(monthKey) {
  const match = /^(\d{4})-(\d{2})$/.exec(String(monthKey || ''));
  if (!match) return null;
  const year = Number(match[1]);
  const monthIdx = Number(match[2]) - 1;
  if (monthIdx < 0 || monthIdx > 11) return null;
  const startMs = Date.UTC(year, monthIdx, 1, 0, 0, 0) - 7 * 60 * 60 * 1000;
  const endMs = Date.UTC(year, monthIdx + 1, 1, 0, 0, 0) - 7 * 60 * 60 * 1000;
  return {
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(endMs).toISOString()
  };
}

async function upsertEquipmentMonthlyStatus({ equipmentId, monthKey, usageStatus, actor, now }) {
  await ensureEquipmentMonthlyTable();
  const status = usageStatus === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE';
  const id = `${equipmentId}_${monthKey}`;
  const actorId = actor?.id || null;
  const actorName = (actor?.full_name && actor.full_name.trim()) ? actor.full_name.trim() : (actor?.username || null);
  await query(`
    IF EXISTS (SELECT 1 FROM dbo.equipment_monthly_status WHERE equipment_id = @equipmentId AND month_key = @monthKey)
    BEGIN
      UPDATE dbo.equipment_monthly_status
      SET usage_status = @status,
          updated_by_id = COALESCE(@actorId, updated_by_id),
          updated_by_name = COALESCE(@actorName, updated_by_name),
          updated_at = @now
      WHERE equipment_id = @equipmentId AND month_key = @monthKey;
    END
    ELSE
    BEGIN
      INSERT INTO dbo.equipment_monthly_status (id, equipment_id, month_key, usage_status, updated_by_id, updated_by_name, updated_at)
      VALUES (@id, @equipmentId, @monthKey, @status, @actorId, @actorName, @now);
    END
  `, { id, equipmentId, monthKey, status, actorId, actorName, now });
}

async function preservePastMonthsBeforeToggle({ equipmentId, prevUsageStatus, targetMonthKey, createdAt, now }) {
  await ensureEquipmentMonthlyTable();
  const createdMonthKey = getThaiMonthKeyFromStr(createdAt);
  const inspMonthsRes = await query(`
    SELECT DISTINCT LEFT(inspection_date, 13) AS dt_prefix
    FROM dbo.inspections
    WHERE inspection_date IS NOT NULL AND inspection_date <> ''
  `);
  const candidateMonths = new Set();
  for (const row of inspMonthsRes.recordset || []) {
    const mk = getThaiMonthKeyFromStr(`${row.dt_prefix}:00:00Z`) || getThaiMonthKeyFromStr(row.dt_prefix);
    if (mk && mk < targetMonthKey && (!createdMonthKey || mk >= createdMonthKey)) {
      candidateMonths.add(mk);
    }
  }
  if (candidateMonths.size === 0) return;

  const existingRes = await query(
    'SELECT month_key FROM dbo.equipment_monthly_status WHERE equipment_id = @equipmentId',
    { equipmentId }
  );
  const existingSet = new Set((existingRes.recordset || []).map(r => r.month_key));

  for (const mk of candidateMonths) {
    if (!existingSet.has(mk)) {
      await upsertEquipmentMonthlyStatus({
        equipmentId,
        monthKey: mk,
        usageStatus: prevUsageStatus,
        actor: null,
        now
      });
    }
  }
}

let lastEquipmentResetCheckMonth = '';
let lastEquipmentResetCheckTime = 0;

async function ensureMonthlyResetOnDemand() {
  const nowMs = Date.now();
  const thai = getThaiTime();
  // Check if month has changed or at least 10 minutes have passed since last check
  if (thai.monthKey !== lastEquipmentResetCheckMonth || nowMs - lastEquipmentResetCheckTime > 10 * 60 * 1000) {
    lastEquipmentResetCheckTime = nowMs;
    try {
      const res = await checkAndRunMonthlyReset();
      if (res && res.resetCount > 0) {
        apiCache.invalidate('equipment');
        apiCache.invalidate('notif_');
      }
      lastEquipmentResetCheckMonth = thai.monthKey;
    } catch (err) {
      console.warn('⚠️ [ON-DEMAND RESET] ไม่สามารถตรวจสอบรอบรีเซ็ตประจำเดือน:', err.message);
    }
  }
}

app.get('/api/equipment', async (req, res) => {
  try {
    // Self-healing: On-demand check to ensure current month status is up-to-date
    await ensureMonthlyResetOnDemand();

    const { type } = req.query;
    const cacheKey = `equipment_${type || 'all'}`;
    const cached = apiCache.get(cacheKey);
    if (cached) return res.json(cached);

    let queryText = 'SELECT * FROM dbo.equipment';
    const params = {};
    if (type) {
      queryText += ' WHERE type = @type';
      params.type = type;
    }
    queryText += ' ORDER BY sequence_number ASC';
    const result = await query(queryText, params);
    const responseData = { equipment: result.recordset || [] };
    apiCache.set(cacheKey, responseData, 30); // 30 seconds cache
    res.json(responseData);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/equipment/bulk', async (req, res) => {
  try {
    const { items } = req.body;
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: 'ไม่มีข้อมูลรายการอุปกรณ์' });
    }

    const now = new Date().toISOString();
    const existingRes = await query('SELECT type, sequence_number FROM dbo.equipment');
    const existing = existingRes.recordset || [];

    const seqsByType = {};
    for (const row of existing) {
      const t = String(row.type || 'EX').toUpperCase();
      if (!seqsByType[t]) seqsByType[t] = new Set();
      seqsByType[t].add(Number(row.sequence_number));
    }

    const createdEquipment = [];

    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx];
      const type = String(item.type || 'EX').toUpperCase().trim();
      if (!seqsByType[type]) seqsByType[type] = new Set();

      let vacantSeq = 1;
      while (seqsByType[type].has(vacantSeq)) {
        vacantSeq++;
      }
      seqsByType[type].add(vacantSeq);

      const code = `${type}-${String(vacantSeq).padStart(3, '0')}`;
      const id = `eq_${type.toLowerCase()}_${Date.now()}_${Math.random().toString(36).substring(2, 7)}_${idx}`;

      const newEquip = {
        id,
        type,
        code,
        sequence_number: vacantSeq,
        category: item.category || '',
        weight: item.weight || '',
        location: item.location || '',
        in_service_date: item.in_service_date || '',
        inspection_sheet_photo: item.inspection_sheet_photo || '',
        location_photo: item.location_photo || '',
        ready_status: item.ready_status || 'READY',
        inspection_status: item.inspection_status || 'PENDING',
        responsible_person: item.responsible_person || '',
        usage_status: item.usage_status || 'ACTIVE',
        defect_status: item.defect_status || 'NORMAL',
        defect_notes: '',
        created_at: now,
        updated_at: now
      };

      await query(`
        INSERT INTO dbo.equipment (
          id, type, code, sequence_number, category, weight, location, in_service_date,
          inspection_sheet_photo, location_photo, ready_status, inspection_status,
          responsible_person, defect_status, defect_notes, usage_status, created_at, updated_at
        ) VALUES (
          @id, @type, @code, @sequence_number, @category, @weight, @location, @in_service_date,
          @inspection_sheet_photo, @location_photo, @ready_status, @inspection_status,
          @responsible_person, @defect_status, @defect_notes, @usage_status, @created_at, @updated_at
        )
      `, newEquip);

      createdEquipment.push(newEquip);
    }

    apiCache.invalidate('equipment');
    apiCache.invalidate('equipment_monthly_status');
    res.json({ success: true, count: createdEquipment.length, equipment: createdEquipment });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/equipment', async (req, res) => {
  try {
    const data = req.body;
    const type = data.type || 'EX';

    const existingRes = await query('SELECT sequence_number FROM dbo.equipment WHERE type = @type ORDER BY sequence_number ASC', { type });
    const existing = existingRes.recordset || [];
    const seqs = new Set(existing.map((e) => Number(e.sequence_number)));

    let vacantSeq = 1;
    while (seqs.has(vacantSeq)) {
      vacantSeq++;
    }

    const code = `${type}-${String(vacantSeq).padStart(3, '0')}`;
    const id = `eq_${type.toLowerCase()}_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    const now = new Date().toISOString();

    await query(`
      INSERT INTO dbo.equipment (
        id, type, code, sequence_number, category, weight, location, in_service_date,
        inspection_sheet_photo, location_photo, ready_status, inspection_status,
        responsible_person, defect_status, defect_notes, usage_status, created_at, updated_at
      ) VALUES (
        @id, @type, @code, @sequence_number, @category, @weight, @location, @in_service_date,
        @inspection_sheet_photo, @location_photo, 'READY', 'PENDING',
        @responsible_person, 'NORMAL', '', @usage_status, @created_at, @updated_at
      )
    `, {
      id,
      type,
      code,
      sequence_number: vacantSeq,
      category: data.category || '',
      weight: data.weight || '',
      location: data.location || '',
      in_service_date: data.in_service_date || '',
      inspection_sheet_photo: data.inspection_sheet_photo || '',
      location_photo: data.location_photo || '',
      responsible_person: data.responsible_person || '',
      usage_status: data.usage_status || 'ACTIVE',
      created_at: now,
      updated_at: now
    });

    const thai = getThaiTime();
    try {
      await upsertEquipmentMonthlyStatus({
        equipmentId: id,
        monthKey: thai.monthKey,
        usageStatus: data.usage_status || 'ACTIVE',
        actor: null,
        now
      });
    } catch (_) {}

    apiCache.invalidate('equipment');
    apiCache.invalidate('equipment_monthly_status');
    res.json({ success: true, id, code, sequence_number: vacantSeq });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/equipment-monthly-status', async (req, res) => {
  try {
    await ensureEquipmentMonthlyTable();
    const cached = apiCache.get('equipment_monthly_status');
    if (cached) return res.json(cached);

    const result = await query('SELECT * FROM dbo.equipment_monthly_status');
    const responseData = { monthly_status: result.recordset || [] };
    apiCache.set('equipment_monthly_status', responseData, 30);
    res.json(responseData);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/equipment-monthly-status/bulk', async (req, res) => {
  try {
    const actor = await requireP3OrAbove(req, res);
    if (!actor) return;

    const { month_key, updates } = req.body;
    if (!/^\d{4}-\d{2}$/.test(String(month_key || ''))) {
      return res.status(400).json({ error: 'รูปแบบเดือนไม่ถูกต้อง (YYYY-MM)' });
    }
    if (!Array.isArray(updates) || updates.length === 0) {
      return res.status(400).json({ error: 'ไม่มีรายการที่ต้องการอัปเดต' });
    }

    const now = new Date().toISOString();
    const currentMonthKey = getThaiTime().monthKey;

    for (const item of updates) {
      if (!item?.equipment_id) continue;
      const nextStatus = item.usage_status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE';
      await upsertEquipmentMonthlyStatus({
        equipmentId: item.equipment_id,
        monthKey: month_key,
        usageStatus: nextStatus,
        actor,
        now
      });
      if (month_key === currentMonthKey) {
        await query(
          'UPDATE dbo.equipment SET usage_status = @status, updated_at = @now WHERE id = @id',
          { status: nextStatus, now, id: item.equipment_id }
        );
      }
    }

    apiCache.invalidate('equipment');
    apiCache.invalidate('equipment_monthly_status');
    res.json({ success: true, month_key, count: updates.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/equipment/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const data = req.body;
    const now = new Date().toISOString();
    const currentMonthKey = getThaiTime().monthKey;
    const targetMonthKey = /^\d{4}-\d{2}$/.test(String(data.month_key || '')) ? String(data.month_key) : currentMonthKey;

    let normalizedUsageStatus = null;
    let shouldUpdateCurrentEquipmentUsage = false;
    if (data.usage_status !== undefined && data.usage_status !== null) {
      normalizedUsageStatus = data.usage_status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE';
      const eqRes = await query('SELECT TOP 1 usage_status, created_at FROM dbo.equipment WHERE id = @id', { id });
      const currentUsageStatus = eqRes.recordset?.[0]?.usage_status || 'ACTIVE';
      const createdAt = eqRes.recordset?.[0]?.created_at || null;
      if (normalizedUsageStatus !== currentUsageStatus || targetMonthKey !== currentMonthKey) {
        const actor = await requireP3OrAbove(req, res);
        if (!actor) return;
        await preservePastMonthsBeforeToggle({
          equipmentId: id,
          prevUsageStatus: currentUsageStatus,
          targetMonthKey,
          createdAt,
          now
        });
        await upsertEquipmentMonthlyStatus({
          equipmentId: id,
          monthKey: targetMonthKey,
          usageStatus: normalizedUsageStatus,
          actor,
          now
        });
        shouldUpdateCurrentEquipmentUsage = targetMonthKey === currentMonthKey;
      }
    }

    await query(`
      UPDATE dbo.equipment SET
        category = COALESCE(@category, category),
        weight = COALESCE(@weight, weight),
        location = COALESCE(@location, location),
        in_service_date = COALESCE(@in_service_date, in_service_date),
        inspection_sheet_photo = COALESCE(@inspection_sheet_photo, inspection_sheet_photo),
        location_photo = COALESCE(@location_photo, location_photo),
        responsible_person = COALESCE(@responsible_person, responsible_person),
        usage_status = COALESCE(@usage_status, usage_status),
        updated_at = @now
      WHERE id = @id
    `, {
      category: data.category !== undefined ? data.category : null,
      weight: data.weight !== undefined ? data.weight : null,
      location: data.location !== undefined ? data.location : null,
      in_service_date: data.in_service_date !== undefined ? data.in_service_date : null,
      inspection_sheet_photo: data.inspection_sheet_photo || null,
      location_photo: data.location_photo || null,
      responsible_person: data.responsible_person !== undefined ? data.responsible_person : null,
      usage_status: shouldUpdateCurrentEquipmentUsage ? normalizedUsageStatus : null,
      now,
      id
    });

    apiCache.invalidate('equipment');
    apiCache.invalidate('equipment_monthly_status');
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/equipment/:id/usage-status', async (req, res) => {
  try {
    const actor = await requireP3OrAbove(req, res);
    if (!actor) return;

    const { id } = req.params;
    const { usage_status, month_key } = req.body;
    const now = new Date().toISOString();
    const status = usage_status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE';
    const currentMonthKey = getThaiTime().monthKey;
    const targetMonthKey = /^\d{4}-\d{2}$/.test(String(month_key || '')) ? String(month_key) : currentMonthKey;

    const eqRes = await query('SELECT TOP 1 usage_status, created_at FROM dbo.equipment WHERE id = @id', { id });
    if (!eqRes.recordset || eqRes.recordset.length === 0) {
      return res.status(404).json({ error: 'ไม่พบข้อมูลอุปกรณ์' });
    }
    const prevUsageStatus = eqRes.recordset[0].usage_status || 'ACTIVE';
    const createdAt = eqRes.recordset[0].created_at || null;

    await preservePastMonthsBeforeToggle({
      equipmentId: id,
      prevUsageStatus,
      targetMonthKey,
      createdAt,
      now
    });
    await upsertEquipmentMonthlyStatus({
      equipmentId: id,
      monthKey: targetMonthKey,
      usageStatus: status,
      actor,
      now
    });

    if (targetMonthKey === currentMonthKey) {
      await query(`
        UPDATE dbo.equipment SET
          usage_status = @status,
          updated_at = @now
        WHERE id = @id
      `, { status, now, id });
    }

    apiCache.invalidate('equipment');
    apiCache.invalidate('equipment_monthly_status');
    res.json({ success: true, usage_status: status, month_key: targetMonthKey });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/equipment/:id', async (req, res) => {
  try {
    const { id } = req.params;
    await query('DELETE FROM dbo.equipment WHERE id = @id', { id });
    try {
      await ensureEquipmentMonthlyTable();
      await query('DELETE FROM dbo.equipment_monthly_status WHERE equipment_id = @id', { id });
    } catch (_) {}
    apiCache.invalidate('equipment');
    apiCache.invalidate('equipment_monthly_status');
    res.json({ success: true, message: 'ลบอุปกรณ์เรียบร้อยแล้ว เลขรหัสจะถูกนำกลับมาใช้ใหม่อัตโนมัติ' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

async function resolvePriorAbnormalInspections({ equipmentId, resolverName, now }) {
  await query(`
    UPDATE dbo.inspections SET
      ready_status = 'READY',
      defect_resolved = 1,
      resolved_at = @now,
      resolved_by = @resolverName
    WHERE equipment_id = @id
      AND is_abnormal = 1
      AND (defect_resolved = 0 OR defect_resolved IS NULL)
  `, { now, resolverName: resolverName || 'ผู้ตรวจสอบ', id: equipmentId });
}

app.post('/api/equipment/:id/resolve-defect', async (req, res) => {
  try {
    const { id } = req.params;
    const { notes, resolver_name } = req.body;
    const now = new Date().toISOString();
    const resolverDisplay = resolver_name || 'ผู้ตรวจสอบ';
    const defectNotes = `แก้ไขเรียบร้อยโดย ${resolverDisplay}: ${notes || 'ตรวจสอบและแก้ไขตามมาตรฐานแล้ว'}`;

    await query(`
      UPDATE dbo.equipment SET
        ready_status = 'READY',
        defect_status = 'RESOLVED',
        defect_notes = @defectNotes,
        defect_photo = NULL,
        updated_at = @now
      WHERE id = @id
    `, { defectNotes, now, id });

    await resolvePriorAbnormalInspections({
      equipmentId: id,
      resolverName: resolverDisplay,
      now
    });

    apiCache.invalidate('equipment');
    apiCache.invalidate('inspections');
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/equipment/:id/clear-defect', async (req, res) => {
  try {
    const actor = await requireP3OrAbove(req, res);
    if (!actor) return;

    const { id } = req.params;
    const { inspection_id, month_key } = req.body || {};
    const eqRes = await query('SELECT TOP 1 id, code FROM dbo.equipment WHERE id = @id', { id });
    if (!eqRes.recordset || eqRes.recordset.length === 0) {
      return res.status(404).json({ error: 'ไม่พบข้อมูลอุปกรณ์' });
    }

    const now = new Date().toISOString();
    const thai = getThaiTime();
    const resolvedBy = (actor.full_name && actor.full_name.trim())
      ? actor.full_name.trim()
      : (actor.username || req.body?.cleared_by_name || 'Admin (P3+)');

    if (inspection_id) {
      const inspRes = await query(
        'SELECT TOP 1 id, inspection_date FROM dbo.inspections WHERE id = @inspection_id AND equipment_id = @id',
        { inspection_id, id }
      );
      const targetInsp = inspRes.recordset?.[0];
      if (!targetInsp) {
        return res.status(404).json({ error: 'ไม่พบประวัติการตรวจที่ต้องการล้างปัญหา' });
      }
      await query(`
        UPDATE dbo.inspections SET
          ready_status = 'READY',
          is_abnormal = 0,
          abnormal_description = '',
          defect_resolved = 0,
          resolved_at = NULL,
          resolved_by = NULL
        WHERE id = @inspection_id AND equipment_id = @id
      `, { inspection_id, id });

      const inspMonthKey = getThaiMonthKeyFromStr(targetInsp.inspection_date);
      if (inspMonthKey === thai.monthKey) {
        const remainingAbn = await query(`
          SELECT TOP 1 id FROM dbo.inspections
          WHERE equipment_id = @id
            AND inspection_date >= @startOfMonth
            AND (is_abnormal = 1 OR defect_resolved = 1)
        `, { id, startOfMonth: thai.startOfMonthIso });
        if (!remainingAbn.recordset || remainingAbn.recordset.length === 0) {
          await query(`
            UPDATE dbo.equipment SET
              ready_status = 'READY',
              defect_status = 'NORMAL',
              defect_notes = '',
              defect_photo = NULL,
              updated_at = @now
            WHERE id = @id
          `, { now, id });
        }
      }
    } else {
      const bounds = month_key ? getMonthBoundsUtcIso(month_key) : null;
      const shouldResetCurrentEq = !month_key || month_key === thai.monthKey;

      if (shouldResetCurrentEq) {
        await query(`
          UPDATE dbo.equipment SET
            ready_status = 'READY',
            defect_status = 'NORMAL',
            defect_notes = '',
            defect_photo = NULL,
            updated_at = @now
          WHERE id = @id
        `, { now, id });
      }

      if (bounds) {
        await query(`
          UPDATE dbo.inspections SET
            ready_status = 'READY',
            is_abnormal = 0,
            abnormal_description = '',
            defect_resolved = 0,
            resolved_at = NULL,
            resolved_by = NULL
          WHERE equipment_id = @id
            AND (is_abnormal = 1 OR defect_resolved = 1)
            AND inspection_date >= @startIso
            AND inspection_date < @endIso
        `, { id, startIso: bounds.startIso, endIso: bounds.endIso });
      } else {
        await query(`
          UPDATE dbo.inspections SET
            ready_status = 'READY',
            is_abnormal = 0,
            abnormal_description = '',
            defect_resolved = 0,
            resolved_at = NULL,
            resolved_by = NULL
          WHERE equipment_id = @id
            AND (is_abnormal = 1 OR defect_resolved = 1)
            AND (inspection_date >= @startOfMonth OR defect_resolved = 0 OR defect_resolved IS NULL)
        `, { id, startOfMonth: thai.startOfMonthIso });
      }
    }

    apiCache.invalidate('equipment');
    apiCache.invalidate('inspections');

    res.json({
      success: true,
      defect_status: 'NORMAL',
      ready_status: 'READY',
      cleared_by: resolvedBy,
      cleared_at: now
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 6. Inspection Submission & History
// ==========================================
app.get('/api/inspections', async (req, res) => {
  try {
    const { equipmentId } = req.query;
    const cacheKey = `inspections_${equipmentId || 'all'}`;
    const cached = apiCache.get(cacheKey);
    if (cached) return res.json(cached);

    let queryText = 'SELECT * FROM dbo.inspections';
    const params = {};
    if (equipmentId) {
      queryText += ' WHERE equipment_id = @equipmentId';
      params.equipmentId = equipmentId;
    }
    queryText += ' ORDER BY inspection_date DESC';
    const result = await query(queryText, params);
    const responseData = { inspections: result.recordset || [] };
    apiCache.set(cacheKey, responseData, 30); // 30 seconds cache
    res.json(responseData);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/inspections', async (req, res) => {
  try {
    const data = req.body;
    const now = new Date().toISOString();
    const inspId = `insp_${Date.now()}`;

    const isAbnormal = data.is_abnormal ? 1 : 0;
    const isResolved = !isAbnormal && Boolean(data.defect_resolved);
    const readyStatus = isAbnormal ? 'NOT_READY' : 'READY';
    const defectStatus = isAbnormal ? 'DEFECT' : (isResolved ? 'RESOLVED' : 'NORMAL');
    const checklistStr = typeof data.checklist_results === 'string'
      ? data.checklist_results
      : JSON.stringify(data.checklist_results || {});

    const resolveDetailText = (data.resolve_notes || data.abnormal_description || '').trim() || 'ตรวจสอบและแก้ไขตามมาตรฐานแล้ว';
    const formattedResolveNote = `แก้ไขเรียบร้อยโดย ${data.inspector_name || 'ผู้ตรวจสอบ'}: ${resolveDetailText}`;
    const inspDescription = isAbnormal
      ? (data.abnormal_description || '')
      : (isResolved ? formattedResolveNote : '');
    const defectNotes = isAbnormal
      ? (data.abnormal_description || '')
      : (isResolved ? formattedResolveNote : '');

    // Insert inspection record atomically with resolution metadata when applicable
    await query(`
      INSERT INTO dbo.inspections (
        id, equipment_id, inspector_id, inspector_name, inspection_date,
        ready_status, checklist_results, inspection_photo, location_photo,
        is_abnormal, abnormal_description, defect_resolved, resolved_at, resolved_by, created_at
      ) VALUES (
        @id, @equipment_id, @inspector_id, @inspector_name, @inspection_date,
        @ready_status, @checklist_results, @inspection_photo, @location_photo,
        @is_abnormal, @abnormal_description, @defect_resolved, @resolved_at, @resolved_by, @created_at
      )
    `, {
      id: inspId,
      equipment_id: data.equipment_id,
      inspector_id: data.inspector_id,
      inspector_name: data.inspector_name,
      inspection_date: now,
      ready_status: readyStatus,
      checklist_results: checklistStr,
      inspection_photo: data.inspection_photo || '',
      location_photo: data.location_photo || '',
      is_abnormal: isAbnormal,
      abnormal_description: inspDescription,
      defect_resolved: isResolved ? 1 : 0,
      resolved_at: isResolved ? now : null,
      resolved_by: isResolved ? (data.inspector_name || 'ผู้ตรวจสอบ') : null,
      created_at: now
    });

    if (isResolved) {
      await resolvePriorAbnormalInspections({
        equipmentId: data.equipment_id,
        resolverName: data.inspector_name || 'ผู้ตรวจสอบ',
        now
      });
    }

    // Update equipment cleanly (clear stale defect_photo when NOT abnormal)
    const defectPhotoToSave = isAbnormal ? (data.defect_photo || data.inspection_photo || null) : null;
    if (isAbnormal) {
      await query(`
        UPDATE dbo.equipment SET
          ready_status = @readyStatus,
          inspection_status = 'INSPECTED',
          latest_inspector = @inspector_name,
          latest_inspection_date = @now,
          defect_status = @defectStatus,
          defect_notes = @defectNotes,
          inspection_sheet_photo = COALESCE(@inspection_photo, inspection_sheet_photo),
          defect_photo = COALESCE(@defect_photo, defect_photo),
          updated_at = @now
        WHERE id = @equipment_id
      `, {
        readyStatus,
        inspector_name: data.inspector_name,
        now,
        defectStatus,
        defectNotes,
        inspection_photo: data.inspection_photo || null,
        defect_photo: defectPhotoToSave,
        equipment_id: data.equipment_id
      });
    } else {
      await query(`
        UPDATE dbo.equipment SET
          ready_status = @readyStatus,
          inspection_status = 'INSPECTED',
          latest_inspector = @inspector_name,
          latest_inspection_date = @now,
          defect_status = @defectStatus,
          defect_notes = @defectNotes,
          inspection_sheet_photo = COALESCE(@inspection_photo, inspection_sheet_photo),
          defect_photo = NULL,
          updated_at = @now
        WHERE id = @equipment_id
      `, {
        readyStatus,
        inspector_name: data.inspector_name,
        now,
        defectStatus,
        defectNotes,
        inspection_photo: data.inspection_photo || null,
        equipment_id: data.equipment_id
      });
    }

    // If abnormal, notify admins
    if (isAbnormal) {
      await insertNotification({
        target_role: 'P3',
        sender_name: data.inspector_name,
        title: 'แจ้งเตือนพบอุปกรณ์ชำรุด/ผิดปกติ',
        message: `อุปกรณ์ ${data.equipment_code || data.equipment_id} พบปัญหา: ${data.abnormal_description}`,
        type: 'DEFECT',
        created_at: now
      });
    }

    // Complete task if linked
    if (data.task_id) {
      await query('UPDATE dbo.tasks SET status = \'COMPLETED\', updated_at = @now WHERE id = @task_id', {
        now,
        task_id: data.task_id
      });
    }

    apiCache.invalidate('inspections');
    apiCache.invalidate('equipment');
    if (data.task_id) apiCache.invalidate('tasks');
    res.json({ success: true, inspection_id: inspId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/inspections/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { inspection_date, inspector_name } = req.body;
    const now = new Date().toISOString();

    await query(`
      UPDATE dbo.inspections SET
        inspection_date = COALESCE(@inspection_date, inspection_date),
        inspector_name = COALESCE(@inspector_name, inspector_name)
      WHERE id = @id
    `, { id, inspection_date, inspector_name });

    // Update equipment latest inspection date if this was the latest
    const inspRes = await query('SELECT TOP 1 equipment_id FROM dbo.inspections WHERE id = @id', { id });
    if (inspRes.recordset && inspRes.recordset[0]) {
      const eqId = inspRes.recordset[0].equipment_id;
      const latestRes = await query(`
        SELECT TOP 1 inspection_date, inspector_name 
        FROM dbo.inspections 
        WHERE equipment_id = @eqId 
        ORDER BY inspection_date DESC
      `, { eqId });

      if (latestRes.recordset && latestRes.recordset[0]) {
        await query(`
          UPDATE dbo.equipment SET
            latest_inspection_date = @latestDate,
            latest_inspector = @latestInspector,
            updated_at = @now
          WHERE id = @eqId
        `, {
          latestDate: latestRes.recordset[0].inspection_date,
          latestInspector: latestRes.recordset[0].inspector_name,
          now,
          eqId
        });
      }
    }

    apiCache.invalidate('inspections');
    apiCache.invalidate('equipment');
    res.json({ success: true, message: 'แก้ไขเวลาตรวจเช็คเรียบร้อยแล้ว' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/inspections/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const now = new Date().toISOString();

    const inspRes = await query('SELECT TOP 1 equipment_id FROM dbo.inspections WHERE id = @id', { id });
    const eqId = inspRes.recordset?.[0]?.equipment_id;

    await query('DELETE FROM dbo.inspections WHERE id = @id', { id });

    if (eqId) {
      const latestRes = await query(`
        SELECT TOP 1 inspection_date, inspector_name 
        FROM dbo.inspections 
        WHERE equipment_id = @eqId 
        ORDER BY inspection_date DESC
      `, { eqId });

      const prev = latestRes.recordset?.[0];
      await query(`
        UPDATE dbo.equipment SET
          latest_inspection_date = @latestDate,
          latest_inspector = @latestInspector,
          updated_at = @now
        WHERE id = @eqId
      `, {
        latestDate: prev ? prev.inspection_date : null,
        latestInspector: prev ? prev.inspector_name : null,
        now,
        eqId
      });
    }

    apiCache.invalidate('inspections');
    apiCache.invalidate('equipment');
    res.json({ success: true, message: 'ลบข้อมูลการตรวจเช็คเรียบร้อยแล้ว' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/inspections/clear-month', async (req, res) => {
  try {
    const { equipment_id, year, month } = req.body;
    const now = new Date();
    const thai = getThaiTime(now);
    const targetYear = year !== undefined ? Number(year) : thai.year;
    const targetMonth = month !== undefined ? Number(month) : thai.month;

    // Align exactly with 00:00:00 Thai Time (UTC+7)
    const startMs = Date.UTC(targetYear, targetMonth, 1, 0, 0, 0) - 7 * 60 * 60 * 1000;
    const endMs = Date.UTC(targetYear, targetMonth + 1, 1, 0, 0, 0) - 7 * 60 * 60 * 1000;
    const startDate = new Date(startMs).toISOString();
    const endDate = new Date(endMs).toISOString();
    const isTargetCurrentMonth = targetYear === thai.year && targetMonth === thai.month;

    let deleteQuery = 'DELETE FROM dbo.inspections WHERE inspection_date >= @startDate AND inspection_date < @endDate';
    const params = { startDate, endDate };

    if (equipment_id) {
      deleteQuery += ' AND equipment_id = @equipment_id';
      params.equipment_id = equipment_id;
    }

    const delRes = await query(deleteQuery, params);

    // Reset equipment status to PENDING (and clear monthly defect state when clearing current month)
    if (equipment_id) {
      const prevLatest = await query(`
        SELECT TOP 1 inspection_date, inspector_name
        FROM dbo.inspections
        WHERE equipment_id = @equipment_id
        ORDER BY inspection_date DESC
      `, { equipment_id });

      const prev = prevLatest.recordset?.[0];
      await query(`
        UPDATE dbo.equipment SET
          inspection_status = CASE WHEN @isCurrent = 1 THEN 'PENDING' ELSE inspection_status END,
          ready_status = CASE WHEN @isCurrent = 1 THEN 'READY' ELSE ready_status END,
          defect_status = CASE WHEN @isCurrent = 1 THEN 'NORMAL' ELSE defect_status END,
          defect_notes = CASE WHEN @isCurrent = 1 THEN '' ELSE defect_notes END,
          defect_photo = CASE WHEN @isCurrent = 1 THEN NULL ELSE defect_photo END,
          latest_inspection_date = @latestDate,
          latest_inspector = @latestInspector,
          updated_at = @now
        WHERE id = @equipment_id
      `, {
        equipment_id,
        isCurrent: isTargetCurrentMonth ? 1 : 0,
        latestDate: prev ? prev.inspection_date : null,
        latestInspector: prev ? prev.inspector_name : null,
        now: now.toISOString()
      });
    } else if (isTargetCurrentMonth) {
      await query(`
        UPDATE dbo.equipment SET
          inspection_status = 'PENDING',
          ready_status = 'READY',
          defect_status = 'NORMAL',
          defect_notes = '',
          defect_photo = NULL,
          updated_at = @now
        WHERE usage_status = 'ACTIVE' OR usage_status IS NULL
      `, {
        now: now.toISOString()
      });
    }

    apiCache.invalidate('inspections');
    apiCache.invalidate('equipment');
    res.json({
      success: true,
      deletedCount: delRes.rowsAffected?.[0] || 0,
      message: equipment_id
        ? 'ล้างประวัติการตรวจเช็คของอุปกรณ์นี้ในรอบเดือนนี้เรียบร้อยแล้ว'
        : 'ล้างประวัติและรีเซ็ตสถานะการตรวจเช็คของเดือนนี้ทั้งหมดเรียบร้อยแล้ว'
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 7. Image Upload & File Serving Endpoints
// ==========================================
app.post('/api/upload', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'ไม่พบไฟล์รูปภาพที่อัปโหลด' });
    }

    const ext = path.extname(req.file.originalname) || '.jpg';
    const safeName = path.basename(req.file.originalname, ext).replace(/[^a-zA-Z0-9_\u0E00-\u0E7F-]/g, '_');
    const filename = `${Date.now()}_${safeName}${ext}`;
    const fileKey = `photos/${filename}`;

    // Write to local cache / uploads directory as reliable backup
    try {
      const localFilePath = path.join(uploadsDir, filename);
      fs.writeFileSync(localFilePath, req.file.buffer);
    } catch (fsErr) {
      console.warn('⚠️ บันทึกไฟล์ลงแคชในเครื่องไม่สำเร็จ:', fsErr.message);
    }

    // Upload to Microsoft Azure Blob Storage (Container: picshesystem)
    if (isBlobStorageConfigured()) {
      try {
        const uploadResult = await uploadImageToAzureBlob(
          req.file.buffer,
          req.file.originalname,
          req.file.mimetype || 'image/jpeg'
        );
        return res.json({
          success: true,
          key: uploadResult.key,
          url: uploadResult.url,
          blob_url: uploadResult.blobUrl,
          storage: 'azure-blob'
        });
      } catch (blobErr) {
        console.warn('⚠️ อัปโหลดไปยัง Azure Blob Storage ไม่สำเร็จ จะใช้การเสิร์ฟไฟล์ผ่าน API ชั่วคราว:', blobErr.message);
      }
    }

    const url = `/api/images/${fileKey}`;
    res.json({ success: true, key: fileKey, url, storage: 'local' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/images/*', async (req, res) => {
  try {
    const subPath = req.params[0] || req.path.replace(/^\/api\/images\//, '');
    const filename = path.basename(subPath);

    // 1. ลองดึงรูปภาพจาก Microsoft Azure Blob Storage (Container: picshesystem) ก่อน
    if (isBlobStorageConfigured()) {
      try {
        const blobData = await getAzureBlobStream(subPath);
        if (blobData && blobData.stream) {
          res.setHeader('Content-Type', blobData.contentType || 'image/jpeg');
          if (blobData.contentLength) {
            res.setHeader('Content-Length', blobData.contentLength);
          }
          res.setHeader('Cache-Control', 'public, max-age=31536000');
          return blobData.stream.pipe(res);
        }
      } catch (blobErr) {
        console.warn('⚠️ ดึงรูปภาพจาก Azure Blob Storage ล้มเหลว ตรวจสอบไฟล์ในเครื่องแทน:', blobErr.message);
      }
    }

    // 2. หากไม่พบใน Blob หรือยังไม่ได้ตั้งค่า Key ให้ค้นหาจากโฟลเดอร์ uploads ในเครื่อง
    const filePath = path.join(uploadsDir, filename);
    if (fs.existsSync(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000');
      return res.sendFile(filePath);
    }

    // 3. Fallback: ลองดึงจาก Remote Cloudflare R2, Worker หรือ Public Azure Blob
    try {
      const remoteCandidates = [
        `https://pub-426ad5b3bf3b47f596fa63ac0ac61749.r2.dev/${subPath}`,
        `https://pub-426ad5b3bf3b47f596fa63ac0ac61749.r2.dev/photos/${filename}`,
        `https://shesystem.anuruk3030.workers.dev/api/images/${subPath}`,
        `https://she-inspection-backend.b-phatcharapong2001.workers.dev/api/images/${subPath}`,
        `https://picshesystem.blob.core.windows.net/picshesystem/${subPath}`
      ];
      for (const rUrl of remoteCandidates) {
        try {
          const resp = await fetch(rUrl, { signal: AbortSignal.timeout(5000) });
          if (resp.ok) {
            const cType = resp.headers.get('content-type');
            if (cType && cType.startsWith('image/')) {
              res.setHeader('Content-Type', cType);
              res.setHeader('Cache-Control', 'public, max-age=31536000');
              const arrayBuffer = await resp.arrayBuffer();
              const buffer = Buffer.from(arrayBuffer);
              // Save to local cache so subsequent requests return instantly
              try {
                fs.writeFileSync(filePath, buffer);
              } catch (_) {}
              return res.send(buffer);
            }
          }
        } catch (_) {}
      }
    } catch (_) {}

    res.status(404).send('Image Not Found in Azure Blob Storage or Local Cache');
  } catch (err) {
    res.status(500).send('Error loading image');
  }
});

// ==========================================
// Delete Images from Azure Blob Storage & Database
// ==========================================
app.post('/api/images/delete', async (req, res) => {
  try {
    const {
      type, // 'single_equipment' | 'all_equipment' | 'single_inspection' | 'single_finding' | 'all_patrol' | 'direct'
      equipmentId,
      field, // 'inspection_sheet_photo' | 'location_photo' | 'defect_photo' | 'inspection_photo'
      inspectionId,
      findingId,
      findingField, // 'photo_url' | 'after_photo_url'
      patrolId,
      url
    } = req.body;

    let deletedBlobs = 0;

    const cleanupFile = async (fileUrlOrKey) => {
      if (!fileUrlOrKey) return;
      try {
        await deleteAzureBlob(fileUrlOrKey);
        deletedBlobs++;
      } catch (err) {
        console.warn('⚠️ deleteAzureBlob error:', err.message);
      }
      try {
        const basename = path.basename(fileUrlOrKey);
        const localPath = path.join(uploadsDir, basename);
        if (fs.existsSync(localPath)) {
          fs.unlinkSync(localPath);
        }
      } catch (_) {}
    };

    // 1. Direct URL/Key deletion
    if (url || type === 'direct') {
      const targetUrl = url || req.body.key;
      if (targetUrl) {
        await cleanupFile(targetUrl);
      }
    }

    // 2. Single Equipment Photo
    if (type === 'single_equipment' && equipmentId && field) {
      const validFields = ['inspection_sheet_photo', 'location_photo', 'defect_photo'];
      if (validFields.includes(field)) {
        const itemRes = await query(`SELECT ${field} FROM dbo.equipment WHERE id = @equipmentId`, { equipmentId });
        const oldUrl = itemRes.recordset?.[0]?.[field];
        if (oldUrl) {
          await cleanupFile(oldUrl);
        }
        await query(`UPDATE dbo.equipment SET ${field} = NULL, updated_at = @now WHERE id = @equipmentId`, {
          equipmentId,
          now: new Date().toISOString()
        });
      }
    }

    // 3. Single Inspection Photo
    if (type === 'single_inspection' && inspectionId && field) {
      const validFields = ['inspection_photo', 'location_photo'];
      if (validFields.includes(field)) {
        const itemRes = await query(`SELECT ${field} FROM dbo.inspections WHERE id = @inspectionId`, { inspectionId });
        const oldUrl = itemRes.recordset?.[0]?.[field];
        if (oldUrl) {
          await cleanupFile(oldUrl);
        }
        await query(`UPDATE dbo.inspections SET ${field} = NULL WHERE id = @inspectionId`, { inspectionId });
      }
    }

    // 4. All Photos of an Equipment
    if (type === 'all_equipment' && equipmentId) {
      const eqRes = await query(
        'SELECT inspection_sheet_photo, location_photo, defect_photo FROM dbo.equipment WHERE id = @equipmentId',
        { equipmentId }
      );
      if (eqRes.recordset?.length > 0) {
        const eq = eqRes.recordset[0];
        for (const f of ['inspection_sheet_photo', 'location_photo', 'defect_photo']) {
          if (eq[f]) {
            await cleanupFile(eq[f]);
          }
        }
        await query(
          'UPDATE dbo.equipment SET inspection_sheet_photo = NULL, location_photo = NULL, defect_photo = NULL, updated_at = @now WHERE id = @equipmentId',
          { equipmentId, now: new Date().toISOString() }
        );
      }

      const inspRes = await query(
        'SELECT id, inspection_photo, location_photo FROM dbo.inspections WHERE equipment_id = @equipmentId',
        { equipmentId }
      );
      for (const insp of inspRes.recordset || []) {
        if (insp.inspection_photo) {
          await cleanupFile(insp.inspection_photo);
        }
        if (insp.location_photo) {
          await cleanupFile(insp.location_photo);
        }
      }
      await query(
        'UPDATE dbo.inspections SET inspection_photo = NULL, location_photo = NULL WHERE equipment_id = @equipmentId',
        { equipmentId }
      );
    }

    // 5. Single Finding Photo
    if (type === 'single_finding' && findingId && findingField) {
      const validFields = ['photo_url', 'after_photo_url'];
      if (validFields.includes(findingField)) {
        const findingRes = await query(`SELECT ${findingField} FROM dbo.safety_findings WHERE id = @findingId`, { findingId });
        const oldUrl = findingRes.recordset?.[0]?.[findingField];
        if (oldUrl) {
          await cleanupFile(oldUrl);
        }
        await query(`UPDATE dbo.safety_findings SET ${findingField} = NULL WHERE id = @findingId`, { findingId });
      }
    }

    // 6. All Photos of a Safety Patrol Round
    if (type === 'all_patrol' && patrolId) {
      const findingsRes = await query(
        'SELECT id, photo_url, after_photo_url FROM dbo.safety_findings WHERE patrol_id = @patrolId',
        { patrolId }
      );
      for (const finding of findingsRes.recordset || []) {
        if (finding.photo_url) {
          await cleanupFile(finding.photo_url);
        }
        if (finding.after_photo_url) {
          await cleanupFile(finding.after_photo_url);
        }
      }
      await query(
        'UPDATE dbo.safety_findings SET photo_url = NULL, after_photo_url = NULL WHERE patrol_id = @patrolId',
        { patrolId }
      );
    }

    res.json({ success: true, message: 'ลบรูปภาพสำเร็จ', deleted_blobs: deletedBlobs });
  } catch (err) {
    console.error('❌ ข้อผิดพลาดในการลบรูปภาพ:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// 2-Year Retention Purge Trigger Endpoint
app.post('/api/cleanup/retention-2years', async (req, res) => {
  try {
    const result = await runRetentionCleanup(2);
    res.json(result);
  } catch (err) {
    console.error('❌ ข้อผิดพลาดในการรัน Retention Cleanup:', err.message);
    res.status(500).json({ error: err.message });
  }
});


// ==========================================
// 8. Tasks Management
// ==========================================
app.get('/api/tasks', async (req, res) => {
  try {
    const { userId } = req.query;
    const cacheKey = `tasks_${userId || 'all'}`;
    const cached = apiCache.get(cacheKey);
    if (cached) return res.json(cached);

    let queryText = 'SELECT * FROM dbo.tasks';
    const params = {};
    if (userId) {
      queryText += ' WHERE assigned_to_id = @userId OR assigned_by_id = @userId';
      params.userId = userId;
    }
    queryText += ' ORDER BY created_at DESC';
    const result = await query(queryText, params);
    const responseData = { tasks: result.recordset || [] };
    apiCache.set(cacheKey, responseData, 30); // 30 seconds cache
    res.json(responseData);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/tasks', async (req, res) => {
  try {
    const data = req.body;
    const id = `tsk_${Date.now()}`;
    const now = new Date().toISOString();

    await query(`
      INSERT INTO dbo.tasks (
        id, title, description, equipment_id, assigned_by_id, assigned_by_name,
        assigned_to_id, assigned_to_name, status, task_type, due_date, created_at, updated_at
      ) VALUES (
        @id, @title, @description, @equipment_id, @assigned_by_id, @assigned_by_name,
        @assigned_to_id, @assigned_to_name, 'PENDING', @task_type, @due_date, @created_at, @updated_at
      )
    `, {
      id,
      title: data.title,
      description: data.description || '',
      equipment_id: data.equipment_id || null,
      assigned_by_id: data.assigned_by_id,
      assigned_by_name: data.assigned_by_name,
      assigned_to_id: data.assigned_to_id,
      assigned_to_name: data.assigned_to_name,
      task_type: data.task_type || 'INSPECTION',
      due_date: data.due_date || '',
      created_at: now,
      updated_at: now
    });

    const assignerName = data.assigned_by_name || 'ผู้มอบหมายงาน';
    const dueDateMsg = data.due_date ? ` (กำหนดเสร็จ: ${data.due_date})` : '';

    await insertNotification({
      recipient_user_id: data.assigned_to_id,
      sender_name: assignerName,
      title: 'คุณได้รับมอบหมายงานใหม่',
      message: `คุณได้รับมอบหมายงาน: "${data.title}" จาก ${assignerName}${dueDateMsg}`,
      type: 'TASK',
      created_at: now
    });

    apiCache.invalidate('tasks');
    res.json({ success: true, id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/tasks/:id/status', async (req, res) => {
  try {
    const { id } = req.params;
    const { status, completer_name, notes } = req.body;
    const now = new Date().toISOString();

    const taskRes = await query('SELECT TOP 1 * FROM dbo.tasks WHERE id = @id', { id });
    const existingTask = taskRes.recordset?.[0];
    if (!existingTask) {
      return res.status(404).json({ error: 'ไม่พบงานที่ระบุ' });
    }

    if (status === 'COMPLETED' && existingTask.status === 'COMPLETED') {
      return res.json({ success: true, message: 'Already completed' });
    }

    const completedAt = status === 'COMPLETED' ? now : null;

    await query(`
      UPDATE dbo.tasks SET
        status = @status,
        updated_at = @now,
        completed_at = @completedAt,
        completion_notes = @notes
      WHERE id = @id
    `, {
      status,
      now,
      completedAt,
      notes: notes || '',
      id
    });

    if (status === 'COMPLETED' && existingTask.status !== 'COMPLETED' && existingTask.assigned_by_id) {
      const doerName = completer_name || existingTask.assigned_to_name || 'ผู้รับมอบหมาย';
      const notesMsg = notes ? ` (บันทึก: ${notes})` : '';

      await insertNotification({
        recipient_user_id: existingTask.assigned_by_id,
        sender_name: doerName,
        title: 'งานที่มอบหมายดำเนินการเสร็จสิ้นแล้ว',
        message: `งาน "${existingTask.title}" ได้รับการทำสำเร็จเรียบร้อยแล้ว โดย ${doerName}${notesMsg}`,
        type: 'TASK',
        created_at: now
      });
    }

    apiCache.invalidate('tasks');
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/tasks/completed', async (req, res) => {
  try {
    const { userId } = req.query;
    let queryText = 'DELETE FROM dbo.tasks WHERE status = \'COMPLETED\'';
    const params = {};
    if (userId) {
      queryText += ' AND (assigned_to_id = @userId OR assigned_by_id = @userId)';
      params.userId = userId;
    }
    const result = await query(queryText, params);
    apiCache.invalidate('tasks');
    res.json({ success: true, deletedCount: result.rowsAffected?.[0] || 0 });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/tasks/:id', async (req, res) => {
  try {
    const { id } = req.params;
    await query('DELETE FROM dbo.tasks WHERE id = @id', { id });
    apiCache.invalidate('tasks');
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 9. Notifications
// ==========================================
app.get('/api/notifications', async (req, res) => {
  try {
    const userId = req.query.userId || '';
    const role = req.query.role || '';

    if (role === 'GUEST' || String(userId).startsWith('guest')) {
      return res.json({ notifications: [] });
    }

    const cacheKey = `notif_${userId || 'anon'}_${role || 'all'}`;
    const cached = apiCache.get(cacheKey);
    if (cached) return res.json(cached);

    const result = await query(`
      SELECT TOP 50 n.* FROM dbo.notifications n
      WHERE (n.recipient_user_id = @userId OR n.recipient_user_id IS NULL)
        AND (
          n.target_role IS NULL 
          OR n.target_role = 'ALL' 
          OR n.target_role = @role
          OR (
            n.target_role = 'SAFETY_COMMITTEE'
            AND EXISTS (
              SELECT 1 FROM dbo.users u
              WHERE u.id = @userId AND u.is_safety_committee = 1
            )
          )
        )
        AND n.id NOT IN (
          SELECT notification_id FROM dbo.user_dismissed_notifications WHERE user_id = @userId
        )
      ORDER BY n.created_at DESC
    `, { userId, role });

    const rawList = result.recordset || [];
    const deduplicated = [];

    for (const n of rawList) {
      const isDuplicate = deduplicated.some((existing) => {
        const sameRecipient = (existing.recipient_user_id || '') === (n.recipient_user_id || '');
        const sameRole = (existing.target_role || '') === (n.target_role || '');
        const titleA = (existing.title || '').trim();
        const titleB = (n.title || '').trim();
        const sameTitle =
          titleA === titleB ||
          (titleA.length > 6 && titleB.length > 6 && (titleA.includes(titleB) || titleB.includes(titleA)));

        if ((sameRecipient || sameRole) && sameTitle) {
          const diffMs = Math.abs(new Date(existing.created_at).getTime() - new Date(n.created_at).getTime());
          if (diffMs < 120000) {
            return true;
          }
        }
        return false;
      });

      if (!isDuplicate) {
        deduplicated.push({
          ...n,
          is_read: Boolean(n.is_read)
        });
      }
    }

    const responseData = { notifications: deduplicated };
    apiCache.set(cacheKey, responseData, 15); // 15 seconds cache
    res.json(responseData);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/notifications/send', async (req, res) => {
  try {
    const { recipient_user_id, target_role, sender_name, title, message, type } = req.body;
    const now = new Date().toISOString();

    const id = await insertNotification({
      recipient_user_id: recipient_user_id || null,
      target_role: target_role || null,
      sender_name: sender_name || 'ระบบ',
      title: title || '',
      message: message || '',
      type: type || 'SYSTEM',
      created_at: now
    });

    apiCache.invalidate('notif_');
    res.json({ success: true, id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/notifications/:id/read', async (req, res) => {
  try {
    const { id } = req.params;
    await query('UPDATE dbo.notifications SET is_read = 1 WHERE id = @id', { id });
    apiCache.invalidate('notif_');
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/notifications/mark-all-read', async (req, res) => {
  try {
    const { userId } = req.body;
    await query('UPDATE dbo.notifications SET is_read = 1 WHERE recipient_user_id = @userId OR recipient_user_id IS NULL', {
      userId: userId || ''
    });
    apiCache.invalidate('notif_');
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/notifications/clear', async (req, res) => {
  try {
    const { user_id, notification_id } = req.body;
    const now = new Date().toISOString();

    if (!user_id) {
      return res.json({ success: true });
    }

    if (notification_id) {
      await query('DELETE FROM dbo.notifications WHERE id = @notification_id AND recipient_user_id = @user_id', {
        notification_id,
        user_id
      });

      await query(`
        IF NOT EXISTS (SELECT 1 FROM dbo.user_dismissed_notifications WHERE user_id = @user_id AND notification_id = @notification_id)
        BEGIN
          INSERT INTO dbo.user_dismissed_notifications (user_id, notification_id, dismissed_at)
          VALUES (@user_id, @notification_id, @now);
        END
      `, { user_id, notification_id, now });
    } else {
      await query('DELETE FROM dbo.notifications WHERE recipient_user_id = @user_id', { user_id });

      await query(`
        INSERT INTO dbo.user_dismissed_notifications (user_id, notification_id, dismissed_at)
        SELECT @user_id, id, @now FROM dbo.notifications
        WHERE (recipient_user_id IS NULL OR recipient_user_id = @user_id)
          AND id NOT IN (SELECT notification_id FROM dbo.user_dismissed_notifications WHERE user_id = @user_id)
      `, { user_id, now });
    }

    apiCache.invalidate('notif_');
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/notifications/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.query.userId || '';
    const now = new Date().toISOString();

    if (userId) {
      await query('DELETE FROM dbo.notifications WHERE id = @id AND recipient_user_id = @userId', { id, userId });
      await query(`
        IF NOT EXISTS (SELECT 1 FROM dbo.user_dismissed_notifications WHERE user_id = @userId AND notification_id = @id)
        BEGIN
          INSERT INTO dbo.user_dismissed_notifications (user_id, notification_id, dismissed_at)
          VALUES (@userId, @id, @now);
        END
      `, { userId, id, now });
    } else {
      await query('DELETE FROM dbo.notifications WHERE id = @id', { id });
    }

    apiCache.invalidate('notif_');
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 10. Safety Committee (คปอ.) Endpoints
// ==========================================

/**
 * Helper to get current Bangkok (UTC+7) date and time strings
 */
function getBangkokDateTime(date = new Date()) {
  const dateStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
  const timeStr = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Bangkok', hour: '2-digit', minute: '2-digit', hour12: false }).format(date);
  return { dateStr, timeStr };
}

app.get('/api/safety-patrols', async (req, res) => {
  try {
    const cached = apiCache.get('patrols');
    if (cached) return res.json(cached);

    // Automatically close any rounds that have reached their closing time
    await runAutoCloseSafetyPatrols();

    const result = await query(`
      SELECT p.*,
        (SELECT COUNT(*) FROM dbo.safety_findings f WHERE f.patrol_id = p.id) as findings_count
      FROM dbo.safety_patrols p
      ORDER BY p.patrol_date DESC, p.created_at DESC
    `);
    const responseData = { patrols: result.recordset || [] };
    apiCache.set('patrols', responseData, 20); // 20 seconds cache
    res.json(responseData);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/safety-patrols', async (req, res) => {
  try {
    const data = req.body;
    const nowObj = new Date();
    const now = data.created_at || nowObj.toISOString();
    const { dateStr: todayStr, timeStr: currentTimeStr } = getBangkokDateTime(nowObj);

    const patrolDate = data.patrol_date;
    const startTime = data.start_time || '10:00';
    const endTime = data.end_time || '11:00';

    // 1. Validation: Date cannot be in the past
    if (patrolDate < todayStr) {
      return res.status(400).json({
        error: 'ไม่สามารถสร้างรายการย้อนหลังได้ (วันที่ต้องเป็นปัจจุบันหรือในอนาคต)'
      });
    }

    // 2. Validation: If today, start_time cannot be before current time (with 1-min buffer for latency)
    if (patrolDate === todayStr) {
      const [curH, curM] = currentTimeStr.split(':').map(Number);
      const totalCurMins = curH * 60 + curM;
      const [startH, startM] = startTime.split(':').map(Number);
      const totalStartMins = startH * 60 + startM;

      if (totalStartMins < totalCurMins - 1) {
        return res.status(400).json({
          error: `ไม่สามารถกำหนดเวลาเริ่มย้อนหลังได้ (เวลาปัจจุบัน: ${currentTimeStr} น.) ต้องกำหนดเวลาเริ่มตั้งแต่ ${currentTimeStr} น. เป็นต้นไป`
        });
      }
    }

    // 3. Validation: End time must be after start time
    if (endTime <= startTime) {
      return res.status(400).json({
        error: 'เวลาสิ้นสุดต้องมากกว่าเวลาเริ่มตรวจ'
      });
    }

    const id = data.id || `patrol_${Date.now()}`;
    const title = data.title || `เดินตรวจ คปอ ประจำวันที่ ${patrolDate}`;
    const timeRange = data.time_range || `${startTime}น.-${endTime}น.`;

    await query(`
      INSERT INTO dbo.safety_patrols (
        id, title, patrol_date, start_time, end_time, time_range,
        location, description, status, extended_until, created_by_id, created_by_name,
        created_at, updated_at
      ) VALUES (
        @id, @title, @patrol_date, @start_time, @end_time, @time_range,
        @location, @description, @status, NULL, @created_by_id, @created_by_name,
        @created_at, @updated_at
      )
    `, {
      id,
      title,
      patrol_date: patrolDate,
      start_time: startTime,
      end_time: endTime,
      time_range: timeRange,
      location: data.location || 'ทั่วทั้งโรงงาน',
      description: data.description || '',
      status: data.status || 'OPEN',
      created_by_id: data.created_by_id,
      created_by_name: data.created_by_name,
      created_at: now,
      updated_at: now
    });

    await insertNotification({
      target_role: 'SAFETY_COMMITTEE',
      sender_name: data.created_by_name || 'แอดมิน คปอ.',
      title: 'เปิดรอบเดินตรวจ คปอ. ใหม่',
      message: `มีรายการเดินตรวจ คปอ. วันที่ ${patrolDate} (${timeRange}) สมาชิก คปอ. สามารถกดเข้าร่วมเพื่อบันทึกข้อมูลได้แล้ว`,
      type: 'SYSTEM',
      created_at: now
    });

    res.json({
      success: true,
      patrol: {
        id,
        title,
        patrol_date: patrolDate,
        start_time: startTime,
        end_time: endTime,
        time_range: timeRange,
        location: data.location || 'ทั่วทั้งโรงงาน',
        description: data.description || '',
        status: data.status || 'OPEN',
        extended_until: null,
        created_by_id: data.created_by_id,
        created_by_name: data.created_by_name,
        created_at: now,
        findings_count: 0
      }
    });
    apiCache.invalidate('patrols');
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin toggle status or reopen (reopening extends for 10 minutes)
app.put('/api/safety-patrols/:id/status', async (req, res) => {
  try {
    const { id } = req.params;
    const { status, extend_minutes, admin_name } = req.body;
    const now = new Date();
    const nowIso = now.toISOString();

    if (status === 'OPEN') {
      const minutes = parseInt(extend_minutes || 10, 10);
      const extendUntilDate = new Date(now.getTime() + minutes * 60 * 1000);
      const extendedUntil = extendUntilDate.toISOString();
      const { timeStr: extendTimeStr } = getBangkokDateTime(extendUntilDate);

      const patRes = await query('SELECT * FROM dbo.safety_patrols WHERE id = @id', { id });
      const patrol = patRes.recordset?.[0];
      const newEndTime = extendTimeStr;
      const newTimeRange = patrol ? `${patrol.start_time}น.-${newEndTime}น. (เปิดต่อ ${minutes} นาที)` : undefined;

      await query(`
        UPDATE dbo.safety_patrols SET
          status = 'OPEN',
          extended_until = @extendedUntil,
          end_time = COALESCE(@newEndTime, end_time),
          time_range = COALESCE(@newTimeRange, time_range),
          updated_at = @nowIso
        WHERE id = @id
      `, { extendedUntil, newEndTime, newTimeRange, nowIso, id });

      if (patrol) {
        await insertNotification({
          target_role: 'SAFETY_COMMITTEE',
          sender_name: admin_name || 'แอดมิน คปอ.',
          title: 'เปิดรับข้อมูล คปอ. ต่อเวลา (+10 นาที)',
          message: `แอดมินเปิดรับข้อมูลต่อสำหรับ "${patrol.title}" อีก ${minutes} นาที (ปิดรับข้อมูลอัตโนมัติเวลา ${newEndTime} น.) สมาชิกสามารถเข้าร่วมบันทึกข้อมูลได้`,
          type: 'SYSTEM',
          created_at: nowIso
        });
      }

      apiCache.invalidate('patrols');
      return res.json({
        success: true,
        status: 'OPEN',
        extended_until: extendedUntil,
        end_time: newEndTime,
        time_range: newTimeRange
      });
    } else {
      await query(`
        UPDATE dbo.safety_patrols SET
          status = 'CLOSED',
          extended_until = NULL,
          updated_at = @nowIso
        WHERE id = @id
      `, { nowIso, id });

      apiCache.invalidate('patrols');
      return res.json({ success: true, status: 'CLOSED' });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin explicitly extend patrol round for 10 minutes
app.post('/api/safety-patrols/:id/extend', async (req, res) => {
  try {
    const { id } = req.params;
    const minutes = parseInt(req.body?.minutes || 10, 10);
    const now = new Date();
    const nowIso = now.toISOString();
    const extendUntilDate = new Date(now.getTime() + minutes * 60 * 1000);
    const extendedUntil = extendUntilDate.toISOString();
    const { timeStr: extendTimeStr } = getBangkokDateTime(extendUntilDate);

    const patRes = await query('SELECT * FROM dbo.safety_patrols WHERE id = @id', { id });
    const patrol = patRes.recordset?.[0];
    if (!patrol) {
      return res.status(404).json({ error: 'ไม่พบรายการเดินตรวจ คปอ.' });
    }

    const newTimeRange = `${patrol.start_time}น.-${extendTimeStr}น. (เปิดต่อ ${minutes} นาที)`;

    await query(`
      UPDATE dbo.safety_patrols SET
        status = 'OPEN',
        extended_until = @extendedUntil,
        end_time = @extendTimeStr,
        time_range = @newTimeRange,
        updated_at = @nowIso
      WHERE id = @id
    `, {
      id,
      extendedUntil,
      extendTimeStr,
      newTimeRange,
      nowIso
    });

    await insertNotification({
      target_role: 'SAFETY_COMMITTEE',
      sender_name: req.body?.admin_name || 'แอดมิน คปอ.',
      title: 'เปิดรับข้อมูล คปอ. ต่อเวลา (+10 นาที)',
      message: `แอดมินเปิดรับข้อมูลต่อสำหรับ "${patrol.title}" อีก ${minutes} นาที (ปิดรับข้อมูลอัตโนมัติเวลา ${extendTimeStr} น.) สมาชิกสามารถเข้าร่วมบันทึกข้อมูลได้`,
      type: 'SYSTEM',
      created_at: nowIso
    });

    apiCache.invalidate('patrols');
    res.json({
      success: true,
      status: 'OPEN',
      extended_until: extendedUntil,
      end_time: extendTimeStr,
      time_range: newTimeRange
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/safety-patrols/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { title, patrol_date, time_range, location, description } = req.body;
    const now = new Date().toISOString();

    await query(`
      UPDATE dbo.safety_patrols SET
        title = COALESCE(@title, title),
        patrol_date = COALESCE(@patrol_date, patrol_date),
        time_range = COALESCE(@time_range, time_range),
        location = COALESCE(@location, location),
        description = COALESCE(@description, description),
        updated_at = @now
      WHERE id = @id
    `, { id, title, patrol_date, time_range, location, description, now });

    apiCache.invalidate('patrols');
    res.json({ success: true, message: 'แก้ไขข้อมูลรอบเดินตรวจเรียบร้อยแล้ว' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/safety-patrols/:id', async (req, res) => {
  try {
    const { id } = req.params;
    await query('DELETE FROM dbo.safety_findings WHERE patrol_id = @id', { id });
    await query('DELETE FROM dbo.safety_patrols WHERE id = @id', { id });
    apiCache.invalidate('patrols');
    apiCache.invalidate('findings');
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 10.2 Safety Findings
app.get('/api/safety-findings', async (req, res) => {
  try {
    const { patrolId, category, responsible_area } = req.query;
    const cacheKey = `findings_${patrolId || 'all'}_${category || 'all'}_${responsible_area || 'all'}`;
    const cached = apiCache.get(cacheKey);
    if (cached) return res.json(cached);

    let queryText = 'SELECT * FROM dbo.safety_findings WHERE 1=1';
    const params = {};
    if (patrolId) {
      queryText += ' AND patrol_id = @patrolId';
      params.patrolId = patrolId;
    }
    if (category) {
      queryText += ' AND category = @category';
      params.category = category;
    }
    if (responsible_area) {
      queryText += ' AND responsible_area = @responsible_area';
      params.responsible_area = responsible_area;
    }
    queryText += ' ORDER BY created_at DESC';
    const result = await query(queryText, params);
    const responseData = { findings: result.recordset || [] };
    apiCache.set(cacheKey, responseData, 20); // 20 seconds cache
    res.json(responseData);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/safety-findings', async (req, res) => {
  try {
    const data = req.body;
    const id = data.id || `find_${Date.now()}`;
    const nowObj = new Date();
    const now = data.created_at || nowObj.toISOString();

    // Verify target safety patrol is currently open, not expired, and has reached start time
    if (data.patrol_id) {
      const patrolRes = await query('SELECT * FROM dbo.safety_patrols WHERE id = @patrolId', { patrolId: data.patrol_id });
      const patrol = patrolRes.recordset?.[0];
      if (patrol) {
        const { dateStr, timeStr } = getBangkokDateTime(nowObj);
        const isExtended = Boolean(patrol.extended_until);
        const isExpired = patrol.extended_until
          ? patrol.extended_until <= now
          : (patrol.patrol_date < dateStr || (patrol.patrol_date === dateStr && patrol.end_time <= timeStr));

        if (patrol.status === 'CLOSED' || isExpired) {
          if (patrol.status === 'OPEN' && isExpired) {
            await query('UPDATE dbo.safety_patrols SET status = \'CLOSED\', updated_at = @now WHERE id = @id', { now, id: patrol.id });
          }
          return res.status(400).json({ error: 'รอบเดินตรวจ คปอ. นี้ปิดรับข้อมูลแล้ว ไม่สามารถบันทึกข้อมูลเพิ่มเติมได้' });
        }

        // Check if patrol has not reached start time yet (locked)
        const isUpcoming = !isExtended && (
          patrol.patrol_date > dateStr ||
          (patrol.patrol_date === dateStr && patrol.start_time > timeStr)
        );

        if (isUpcoming) {
          return res.status(400).json({
            error: `รอบเดินตรวจ คปอ. นี้ยังไม่ถึงเวลาเริ่ม (เริ่มเวลา ${patrol.start_time} น.)`
          });
        }
      }
    }

    const isRecommend = data.category === 'RECOMMEND';
    const defaultStatus = isRecommend ? 'PENDING_ACTION' : 'COMMENDED';
    const normalizedSubType = (data.sub_type === 'NEAR_MISS' || data.sub_type === 'ACCIDENT')
      ? 'UNSAFE_CONDITION'
      : data.sub_type;

    await query(`
      INSERT INTO dbo.safety_findings (
        id, patrol_id, category, sub_type, location, description,
        recommendation, photo_url, reporter_id, reporter_name,
        reporter_department, responsible_area, status, created_at, updated_at
      ) VALUES (
        @id, @patrol_id, @category, @sub_type, @location, @description,
        @recommendation, @photo_url, @reporter_id, @reporter_name,
        @reporter_department, @responsible_area, @status, @created_at, @updated_at
      )
    `, {
      id,
      patrol_id: data.patrol_id,
      category: data.category,
      sub_type: normalizedSubType || (isRecommend ? 'UNSAFE_CONDITION' : 'GOOD_PRACTICE'),
      location: data.location || '',
      description: data.description || '',
      recommendation: data.recommendation || '',
      photo_url: data.photo_url || '',
      reporter_id: data.reporter_id,
      reporter_name: data.reporter_name,
      reporter_department: data.reporter_department || '',
      responsible_area: data.responsible_area ? data.responsible_area.trim() : null,
      status: data.status || defaultStatus,
      created_at: now,
      updated_at: now
    });

    apiCache.invalidate('findings');
    apiCache.invalidate('patrols');
    res.json({ success: true, id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/safety-findings/:id/resolve', async (req, res) => {
  try {
    const { id } = req.params;
    const data = req.body;
    const now = new Date().toISOString();

    await query(`
      UPDATE dbo.safety_findings SET
        after_photo_url = @after_photo_url,
        action_taken = @action_taken,
        resolved_by_id = @resolved_by_id,
        resolved_by_name = @resolved_by_name,
        resolved_at = @now,
        status = 'PENDING_REVIEW',
        reject_reason = NULL,
        updated_at = @now
      WHERE id = @id
    `, {
      after_photo_url: data.after_photo_url || '',
      action_taken: data.action_taken || '',
      resolved_by_id: data.resolved_by_id,
      resolved_by_name: data.resolved_by_name,
      now,
      id
    });

    await insertNotification({
      target_role: 'P3',
      sender_name: data.resolved_by_name || 'สมาชิก คปอ.',
      title: 'มีการส่งผลแก้ไขปัญหา (Before/After) รอตรวจสอบ',
      message: `รายการที่ "${data.location || 'คปอ.'}" ได้รับการแก้ไขและแนบรูปผลการแก้ไขแล้ว กรุณาเข้าตรวจสอบผล`,
      type: 'TASK',
      created_at: now
    });

    apiCache.invalidate('findings');
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/safety-findings/:id/review', async (req, res) => {
  try {
    const { id } = req.params;
    const { approved, reviewer_id, reviewer_name, reject_reason } = req.body;
    const now = new Date().toISOString();

    const findingRes = await query('SELECT TOP 1 * FROM dbo.safety_findings WHERE id = @id', { id });
    const finding = findingRes.recordset?.[0];
    if (!finding) {
      return res.status(404).json({ error: 'ไม่พบรายการที่ต้องการตรวจสอบ' });
    }

    const newStatus = approved ? 'APPROVED' : 'REJECTED';

    await query(`
      UPDATE dbo.safety_findings SET
        status = @newStatus,
        reviewed_by_id = @reviewer_id,
        reviewed_by_name = @reviewer_name,
        reviewed_at = @now,
        reject_reason = @reject_reason,
        updated_at = @now
      WHERE id = @id
    `, {
      newStatus,
      reviewer_id,
      reviewer_name,
      now,
      reject_reason: approved ? null : (reject_reason || 'ต้องดำเนินการแก้ไขเพิ่มเติม'),
      id
    });

    const targetUserId = finding.resolved_by_id || finding.reporter_id;
    if (targetUserId) {
      const title = approved ? 'การแก้ไขปัญหาผ่านการตรวจสอบแล้ว' : 'ผลการแก้ไขไม่ผ่าน (ส่งกลับไปแก้ใหม่)';
      const message = approved
        ? `รายการที่ "${finding.location}" ผ่านการตรวจสอบจากแอดมิน (${reviewer_name || 'แอดมิน'}) บันทึกผลสำเร็จเรียบร้อยแล้ว`
        : `รายการที่ "${finding.location}" ไม่ผ่านการตรวจสอบ: "${reject_reason || 'กรุณาแก้ไขเพิ่มเติม'}" กรุณาดำเนินการแก้ไขและส่งรูปภาพผลการแก้ไขใหม่อีกครั้ง`;

      await insertNotification({
        recipient_user_id: targetUserId,
        sender_name: reviewer_name || 'แอดมิน คปอ.',
        title,
        message,
        type: approved ? 'SYSTEM' : 'ALERT',
        created_at: now
      });
    }

    apiCache.invalidate('findings');
    res.json({ success: true, status: newStatus });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/safety-findings/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { category, sub_type, location, description, recommendation, photo_url, responsible_area } = req.body;
    const now = new Date().toISOString();

    const normalizedSubType = (sub_type === 'NEAR_MISS' || sub_type === 'ACCIDENT')
      ? 'UNSAFE_CONDITION'
      : sub_type;

    const hasResponsibleArea = responsible_area !== undefined ? 1 : 0;
    const responsibleAreaVal = responsible_area ? responsible_area.trim() : null;

    await query(`
      UPDATE dbo.safety_findings SET
        category = COALESCE(@category, category),
        sub_type = COALESCE(@sub_type, sub_type),
        location = COALESCE(@location, location),
        description = COALESCE(@description, description),
        recommendation = COALESCE(@recommendation, recommendation),
        photo_url = COALESCE(@photo_url, photo_url),
        responsible_area = CASE WHEN @has_responsible_area = 1 THEN @responsible_area ELSE responsible_area END,
        updated_at = @now
      WHERE id = @id
    `, {
      id,
      category,
      sub_type: normalizedSubType,
      location,
      description,
      recommendation,
      photo_url,
      has_responsible_area: hasResponsibleArea,
      responsible_area: responsibleAreaVal,
      now
    });

    apiCache.invalidate('findings');
    res.json({ success: true, message: 'แก้ไขข้อมูลรายการตรวจ คปอ. เรียบร้อยแล้ว' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/safety-findings/:id', async (req, res) => {
  try {
    const { id } = req.params;
    await query('DELETE FROM dbo.safety_findings WHERE id = @id', { id });
    apiCache.invalidate('findings');
    apiCache.invalidate('patrols');
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 11. Manual Cron Trigger Endpoints
// ==========================================
app.post('/api/cron/monthly-reset', async (req, res) => {
  try {
    const result = await checkAndRunMonthlyReset({ force: true });
    apiCache.clear();
    res.json({ success: true, message: 'Monthly reset completed manually', ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/cron/yearly-cleanup', async (req, res) => {
  try {
    await runYearlyCleanup();
    apiCache.clear();
    res.json({ success: true, message: 'Yearly cleanup completed manually' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 12. Equipment Categories Endpoints (Dropdowns)
// ==========================================
app.get('/api/equipment-categories', async (req, res) => {
  try {
    const cached = apiCache.get('equipment_categories');
    if (cached) return res.json(cached);

    const result = await query(`
      SELECT id, equipment_type, name, created_at
      FROM dbo.equipment_categories
      ORDER BY created_at ASC
    `);
    const responseData = { categories: result.recordset || [] };
    apiCache.set('equipment_categories', responseData, 120);
    res.json(responseData);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/equipment-categories', async (req, res) => {
  try {
    const { id, equipment_type = 'EX', name } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ error: 'กรุณากรอกชื่อชนิดอุปกรณ์' });
    }
    const catId = id || `cat_${Date.now()}`;
    const cleanName = name.trim();
    const now = new Date().toISOString();

    await query(`
      IF NOT EXISTS (SELECT 1 FROM dbo.equipment_categories WHERE id = @id OR (equipment_type = @equipment_type AND name = @name))
      BEGIN
        INSERT INTO dbo.equipment_categories (id, equipment_type, name, created_at)
        VALUES (@id, @equipment_type, @name, @created_at)
      END
    `, {
      id: catId,
      equipment_type,
      name: cleanName,
      created_at: now
    });

    apiCache.invalidate('equipment_categories');
    res.json({ success: true, category: { id: catId, equipment_type, name: cleanName, created_at: now } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/equipment-categories/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { name } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ error: 'กรุณากรอกชื่อชนิดอุปกรณ์' });
    }

    await query(`
      UPDATE dbo.equipment_categories
      SET name = @name
      WHERE id = @id
    `, {
      id,
      name: name.trim()
    });

    apiCache.invalidate('equipment_categories');
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/equipment-categories/:id', async (req, res) => {
  try {
    const { id } = req.params;
    await query(`DELETE FROM dbo.equipment_categories WHERE id = @id`, { id });
    apiCache.invalidate('equipment_categories');
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 13. Inspection Checklist Items Endpoints (P4)
// ==========================================
app.get('/api/checklists', async (req, res) => {
  try {
    const { type } = req.query;
    const cacheKey = type ? `checklists_${type}` : 'checklists_all';
    const cached = apiCache.get(cacheKey);
    if (cached) return res.json(cached);

    let sqlQuery = `
      SELECT id, equipment_type, label, description, applicable_category, order_index, is_active, created_at
      FROM dbo.checklist_items
      WHERE is_active = 1
    `;
    const params = {};
    if (type) {
      sqlQuery += ` AND equipment_type = @type`;
      params.type = type;
    }
    sqlQuery += ` ORDER BY equipment_type ASC, order_index ASC`;

    const result = await query(sqlQuery, params);
    const responseData = { checklists: result.recordset || [] };
    apiCache.set(cacheKey, responseData, 120);
    res.json(responseData);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/checklists', async (req, res) => {
  try {
    const { id, equipment_type, label, description, applicable_category = 'ALL', order_index, is_active = true } = req.body;
    if (!equipment_type || !label || !label.trim()) {
      return res.status(400).json({ error: 'กรุณาระบุประเภทอุปกรณ์และหัวข้อการตรวจเช็ค' });
    }
    const itemId = id || `${equipment_type.toLowerCase()}_${Date.now()}`;
    const now = new Date().toISOString();

    await query(`
      INSERT INTO dbo.checklist_items (id, equipment_type, label, description, applicable_category, order_index, is_active, created_at)
      VALUES (@id, @equipment_type, @label, @description, @applicable_category, @order_index, @is_active, @created_at)
    `, {
      id: itemId,
      equipment_type,
      label: label.trim(),
      description: description ? description.trim() : null,
      applicable_category: applicable_category || 'ALL',
      order_index: order_index || 99,
      is_active: is_active ? 1 : 0,
      created_at: now
    });

    apiCache.invalidate('checklists');
    res.json({ success: true, item: { id: itemId, equipment_type, label, description, applicable_category, order_index, is_active } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/checklists/reorder', async (req, res) => {
  try {
    const { type, itemIds } = req.body;
    if (!Array.isArray(itemIds) || itemIds.length === 0) {
      return res.status(400).json({ error: 'กรุณาส่งรายการ itemIds' });
    }

    for (let i = 0; i < itemIds.length; i++) {
      await query(`
        UPDATE dbo.checklist_items
        SET order_index = @order_index
        WHERE id = @id
      `, {
        id: itemIds[i],
        order_index: i + 1
      });
    }

    apiCache.invalidate('checklists');
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/checklists/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { label, description, applicable_category, order_index, is_active } = req.body;

    await query(`
      UPDATE dbo.checklist_items
      SET label = COALESCE(@label, label),
          description = @description,
          applicable_category = COALESCE(@applicable_category, applicable_category),
          order_index = COALESCE(@order_index, order_index),
          is_active = COALESCE(@is_active, is_active)
      WHERE id = @id
    `, {
      id,
      label: label ? label.trim() : null,
      description: description !== undefined ? (description ? description.trim() : null) : null,
      applicable_category: applicable_category || null,
      order_index: order_index !== undefined ? order_index : null,
      is_active: is_active !== undefined ? (is_active ? 1 : 0) : null
    });

    apiCache.invalidate('checklists');
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/checklists/:id', async (req, res) => {
  try {
    const { id } = req.params;
    await query(`DELETE FROM dbo.checklist_items WHERE id = @id`, { id });
    apiCache.invalidate('checklists');
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/checklists/reset-default', async (req, res) => {
  try {
    await query(`TRUNCATE TABLE dbo.checklist_items;`);

    await query(`
      INSERT INTO dbo.checklist_items (id, equipment_type, label, description, applicable_category, order_index, is_active, created_at)
      VALUES
        -- EX
        ('ex_code_tag', 'EX', N'ป้ายรหัสของอุปกรณ์ตรงกัน อุปกรณ์:สถานที่', N'รหัสอุปกรณ์บนตัวถังตรงกับป้ายบอกตำแหน่งที่ติดตั้ง', 'ALL', 1, 1, '2025-01-01T00:00:00+07:00'),
        ('ex_pressure', 'EX', N'เกจวัดแรงดัน (เกจชี้อยู่ในแถบสีเขียวปกติ)', N'เข็มชี้อยู่ในช่วงที่กำหนด ไม่ตกและไม่เกิน', 'DRY_CHEMICAL', 2, 1, '2025-01-01T00:00:00+07:00'),
        ('ex_weight', 'EX', N'น้ำหนักถัง (ตรงตามเกณฑ์มาตรฐานที่ระบุ)', N'น้ำหนักสารดับเพลิงอยู่ในเกณฑ์มาตรฐาน ชั่งตรวจเช็คน้ำหนักตามรอบ', 'CO2', 3, 1, '2025-01-01T00:00:00+07:00'),
        ('ex_body', 'EX', N'สภาพตัวถังภายนอก (ไม่ผุกร่อน ไม่บวม ไม่บุบ ไม่เป็นสนิม)', N'ตัวถังและสีสมบูรณ์ ไม่ผุพัง', 'ALL', 4, 1, '2025-01-01T00:00:00+07:00'),
        ('ex_pin_seal', 'EX', N'สลักนิรภัยและซีลล็อก (อยู่ในสภาพเรียบร้อย ไม่หลุด/ชำรุด)', N'สลักล็อกแน่นหนา มีซีลพลาสติกล็อกครบถ้วน', 'ALL', 5, 1, '2025-01-01T00:00:00+07:00'),
        ('ex_hose', 'EX', N'สายฉีดและหัวฉีด (ไม่แตกร้าว ไม่ฉีกขาด ไม่อุดตัน)', N'สายยางยืดหยุ่นดี ไม่มีฝุ่นหรือแมลงอุดตันในหัวฉีด', 'ALL', 6, 1, '2025-01-01T00:00:00+07:00'),
        ('ex_label', 'EX', N'ป้ายกำกับและวิธีการใช้งาน (ชัดเจน อ่านง่าย ไม่หลุดลอก)', N'แสดงประเภทเพลิง Class A, B, C, K ชัดเจน', 'ALL', 7, 1, '2025-01-01T00:00:00+07:00'),
        ('ex_access', 'EX', N'จุดติดตั้งและสิ่งกีดขวาง (เข้าถึงสะดวก ไม่มีสิ่งของบัง)', N'ไม่มีโต๊ะ ลัง หรือสิ่งของวางกีดขวางในระยะ 1 เมตร', 'ALL', 8, 1, '2025-01-01T00:00:00+07:00'),
        -- FHC
        ('fhc_code_tag', 'FHC', N'ป้ายรหัสของอุปกรณ์ตรงกัน อุปกรณ์:สถานที่', N'รหัสอุปกรณ์บนตู้ตรงกับป้ายบอกตำแหน่งที่ติดตั้ง', 'ALL', 1, 1, '2025-01-01T00:00:00+07:00'),
        ('fhc_glass', 'FHC', N'กระจกและบานตู้ (ไม่แตก ปิดสนิท กุญแจ/ตัวล็อกเปิดได้ปกติ)', N'บานตู้เปิด-ปิดได้สะดวก กระจกใส ไม่แตกร้าว', 'ALL', 2, 1, '2025-01-01T00:00:00+07:00'),
        ('fhc_valve', 'FHC', N'ข้อต่อและวาล์วควบคุมน้ำ (ไม่รั่วซึม เปิด-ปิดสะดวก ไม่ฝืด)', N'วาล์วน้ำไม่หยด ไม่รั่วซึม หมุนได้ปกติ', 'ALL', 3, 1, '2025-01-01T00:00:00+07:00'),
        ('fhc_hose', 'FHC', N'สายส่งน้ำดับเพลิง (พับทบเรียบร้อย สภาพดี ไม่เปื่อย/ฉีกขาด)', N'สายผ้าใบแห้งสนิท พับเก็บอย่างถูกต้อง', 'ALL', 4, 1, '2025-01-01T00:00:00+07:00'),
        ('fhc_nozzle', 'FHC', N'หัวฉีดปรับฝอย (หมุนปรับม่านน้ำและปิด-เปิดได้คล่องตัว)', N'หัวฉีดทองเหลืองหรืออัลลอยด์ทำงานได้เต็มประสิทธิภาพ', 'ALL', 5, 1, '2025-01-01T00:00:00+07:00'),
        ('fhc_f_wrench', 'FHC', N'มีประแจ F และเลขตรงกับตู้', N'มีประแจขันวาล์ว (ประแจ F) แขวนอยู่ภายในตู้ และระบุหมายเลขตรงกับหมายเลขตู้', 'ALL', 6, 1, '2025-01-01T00:00:00+07:00'),
        ('fhc_access', 'FHC', N'พื้นที่ด้านหน้าตู้ (โล่ง ไม่มีสิ่งของวางกีดขวาง)', N'พื้นที่หน้าตู้ระยะ 1 เมตรไม่มีสิ่งกีดขวางการปฏิบัติงาน', 'ALL', 7, 1, '2025-01-01T00:00:00+07:00'),
        -- FH
        ('fh_code_tag', 'FH', N'ป้ายรหัสของอุปกรณ์ตรงกัน อุปกรณ์:สถานที่', N'รหัสอุปกรณ์บนตู้ตรงกับป้ายบอกตำแหน่งที่ติดตั้ง', 'ALL', 1, 1, '2025-01-01T00:00:00+07:00'),
        ('fh_body', 'FH', N'สภาพตู้ภายนอก (สะอาด สีแดงไม่ลอก บานพับแข็งแรง)', N'ตู้เหล็กอบสีแดง ไม่มีสนิม บานพับไม่ตก', 'ALL', 2, 1, '2025-01-01T00:00:00+07:00'),
        ('fh_reel', 'FH', N'ม้วนสายส่งน้ำ/แร็คหมุน (ม้วนเก็บเรียบร้อย หมุนจ่ายสายคล่องตัว)', N'ล้อม้วนสายหมุนได้ลื่น ไม่ติดขัด', 'ALL', 3, 1, '2025-01-01T00:00:00+07:00'),
        ('fh_hose_seal', 'FH', N'สภาพสายส่งน้ำและข้อต่อ (ยางไม่แห้งกรอบ ปลอกยึดแน่นหนา)', N'สายไม่แตกลายงา ข้อต่อสวมเร็วล็อคแน่น', 'ALL', 4, 1, '2025-01-01T00:00:00+07:00'),
        ('fh_main_valve', 'FH', N'วาล์วน้ำหลัก (ไม่ฝืด ไม่พบน้ำรั่วซึมตลอดเวลา)', N'วาล์ว Angle Valve เปิด-ปิดได้ปกติ ไม่ซึม', 'ALL', 5, 1, '2025-01-01T00:00:00+07:00'),
        ('fh_gasket', 'FH', N'ปะเก็นยางข้อต่อ (ยืดหยุ่นดี ไม่เปื่อยยุ่ย)', N'ปะเก็นยางโอริงอยู่ครบ ไม่กรอบแตก', 'ALL', 6, 1, '2025-01-01T00:00:00+07:00'),
        ('fh_f_wrench', 'FH', N'มีประแจ F และเลขตรงกับตู้', N'มีประแจขันวาล์ว (ประแจ F) แขวนอยู่ภายในตู้ และระบุหมายเลขตรงกับหมายเลขตู้', 'ALL', 7, 1, '2025-01-01T00:00:00+07:00'),
        -- HD
        ('hd_code_tag', 'HD', N'ป้ายรหัสของอุปกรณ์ตรงกัน อุปกรณ์:สถานที่', N'รหัสอุปกรณ์ตรงกับป้ายบอกตำแหน่งที่ติดตั้ง', 'ALL', 1, 1, '2025-01-01T00:00:00+07:00'),
        ('hd_cap', 'HD', N'ฝาครอบเกลียวและโซ่คล้อง (มีครบถ้วน ยึดแน่น ไม่สูญหาย)', N'ฝาครอบปิดแน่น ป้องกันเศษขยะและสิ่งแปลกปลอม', 'ALL', 2, 1, '2025-01-01T00:00:00+07:00'),
        ('hd_thread', 'HD', N'เกลียวทางเข้า-ออกน้ำ (เกลียวสมบูรณ์ ไม่หวาน ไม่บุบสลาย)', N'เกลียวสะอาด สามารถต่อกับสายดับเพลิงได้ทันที', 'ALL', 3, 1, '2025-01-01T00:00:00+07:00'),
        ('hd_valve', 'HD', N'วาล์วเปิด-ปิดน้ำ (เปิด-ปิดคล่องตัว ไม่ติดตาย ไม่รั่วซึม)', N'สามารถขันเปิด-ปิดน้ำประปาดับเพลิงได้', 'ALL', 4, 1, '2025-01-01T00:00:00+07:00'),
        ('hd_paint_sign', 'HD', N'การทาสีและเครื่องหมายเตือน (สีแดงสดใส มีป้ายเตือนห้ามจอดรถขวาง)', N'สังเกตเห็นได้ง่ายในเวลากลางวันและกลางคืน', 'ALL', 5, 1, '2025-01-01T00:00:00+07:00'),
        ('hd_base', 'HD', N'ตัวเรือนและฐานรากคอนกรีต (มั่นคงแข็งแรง ไม่แตกร้าวหรือทรุดตัว)', N'ติดตั้งยึดติดพื้นมั่นคง ไม่เอียงหรือโยกคลอน', 'ALL', 6, 1, '2025-01-01T00:00:00+07:00'),
        ('hd_clearance', 'HD', N'รัศมีโดยรอบหัวดับเพลิง (ระยะ 1-3 เมตร โล่งแจ้ง ไม่มีสิ่งกีดขวาง)', N'รถดับเพลิงสามารถเข้าเทียบและต่อสายได้สะดวกรวดเร็ว', 'ALL', 7, 1, '2025-01-01T00:00:00+07:00'),
        -- FDC
        ('fdc_code_tag', 'FDC', N'ป้ายรหัสของอุปกรณ์ตรงกัน อุปกรณ์:สถานที่', N'รหัสอุปกรณ์ตรงกับป้ายบอกตำแหน่งที่ติดตั้ง', 'ALL', 1, 1, '2025-01-01T00:00:00+07:00'),
        ('fdc_cap', 'FDC', N'ฝาปิดและโซ่คล้อง (มีฝาปิดป้องกันสิ่งแปลกปลอม โซ่คล้องยึดแน่น)', N'ฝาปิดครบถ้วน ป้องกันเศษหิน ดิน หรือสิ่งอุดตันในท่อ', 'ALL', 2, 1, '2025-01-01T00:00:00+07:00'),
        ('fdc_thread', 'FDC', N'เกลียวข้อต่อรับน้ำ (เกลียวสมบูรณ์ ไม่บุบสลาย ไม่หวาน)', N'เกลียวและเขี้ยวข้อต่อสวมเร็วอยู่ในสภาพสมบูรณ์ พร้อมต่อสายส่งน้ำ', 'ALL', 3, 1, '2025-01-01T00:00:00+07:00'),
        ('fdc_clapper', 'FDC', N'ลิ้นกันกลับ/เช็ควาล์ว (Clapper Valve หมุน/ปิดเปิดได้คล่อง ไม่ติดขัด)', N'ลิ้นเปิด-ปิดทางเดียวทำงานได้ปกติ ไม่ติดขัด น้ำไม่ไหลย้อนกลับ', 'ALL', 4, 1, '2025-01-01T00:00:00+07:00'),
        ('fdc_gasket', 'FDC', N'ปะเก็นยางข้อต่อ (ยืดหยุ่นดี ไม่เปื่อยยุ่ย ไม่แตกลายงา)', N'ปะเก็นยางอยู่ครบถ้วน ป้องกันน้ำรั่วซึมขณะอัดแรงดัน', 'ALL', 5, 1, '2025-01-01T00:00:00+07:00'),
        ('fdc_sign', 'FDC', N'ป้ายสัญลักษณ์และบอกประเภทระบบ (ชัดเจน ไม่หลุดลอก)', N'มีป้ายระบุ FDC สำหรับระบบสปริงเกลอร์ (Auto Sprinkler) หรือสายฉีด (Standpipe)', 'ALL', 6, 1, '2025-01-01T00:00:00+07:00'),
        ('fdc_clearance', 'FDC', N'ทางเข้าถึงและพื้นที่โดยรอบ (ระยะ 1-3 เมตร โล่งแจ้ง ไม่มีสิ่งกีดขวาง)', N'รถดับเพลิงสามารถเข้าเทียบและต่อสายส่งน้ำเข้าอาคารได้ทันที', 'ALL', 7, 1, '2025-01-01T00:00:00+07:00');
    `);

    apiCache.invalidate('checklists');
    res.json({ success: true, message: 'Reset checklist items to defaults' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// SPA Client-Side Routing Fallback
// ==========================================
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api')) return next();
  const targetDir = fs.existsSync(distDir) ? distDir : path.join(__dirname, '..', 'build');
  const indexFile = path.join(targetDir, 'index.html');
  if (fs.existsSync(indexFile)) {
    return res.sendFile(indexFile);
  }
  next();
});

// ==========================================
// Start Server
// ==========================================
async function start() {
  try {
    console.log('🚀 กำลังเริ่มต้น SHE System API (Azure SQL Database)...');
    
    // Optional schema setup check (non-blocking)
    initSchema().catch((e) => console.log('Schema init notice:', e.message));

    // De-duplicate users table if duplicate records exist for the same username
    try {
      await query(`
        WITH CTE AS (
          SELECT id, username,
                 ROW_NUMBER() OVER(
                   PARTITION BY LOWER(LTRIM(RTRIM(username)))
                   ORDER BY COALESCE(updated_at, created_at) DESC
                 ) as rn
          FROM dbo.users
          WHERE username IS NOT NULL AND LTRIM(RTRIM(username)) <> ''
        )
        DELETE FROM CTE WHERE rn > 1;
      `);
    } catch (e) {
      console.log('User duplicate cleanup notice:', e.message);
    }

    // Normalize any legacy/external R2 photo URLs in database to local/Azure /api/images/ path
    try {
      await query(`
        UPDATE dbo.equipment
        SET inspection_sheet_photo = REPLACE(inspection_sheet_photo, 'https://pub-426ad5b3bf3b47f596fa63ac0ac61749.r2.dev/', '/api/images/'),
            location_photo = REPLACE(location_photo, 'https://pub-426ad5b3bf3b47f596fa63ac0ac61749.r2.dev/', '/api/images/')
        WHERE inspection_sheet_photo LIKE '%pub-426ad5b3bf3b47f596fa63ac0ac61749.r2.dev%'
           OR location_photo LIKE '%pub-426ad5b3bf3b47f596fa63ac0ac61749.r2.dev%';

        UPDATE dbo.inspections
        SET inspection_photo = REPLACE(inspection_photo, 'https://pub-426ad5b3bf3b47f596fa63ac0ac61749.r2.dev/', '/api/images/'),
            location_photo = REPLACE(location_photo, 'https://pub-426ad5b3bf3b47f596fa63ac0ac61749.r2.dev/', '/api/images/')
        WHERE inspection_photo LIKE '%pub-426ad5b3bf3b47f596fa63ac0ac61749.r2.dev%'
           OR location_photo LIKE '%pub-426ad5b3bf3b47f596fa63ac0ac61749.r2.dev%';
      `);
      console.log('✅ ตรวจสอบและแปลง URL รูปภาพในฐานข้อมูล Azure SQL เรียบร้อย');
    } catch (e) {
      console.log('Photo URL normalization notice:', e.message);
    }

    // Ensure notifications table target_role column can hold 'SAFETY_COMMITTEE'
    try {
      await query(`
        IF EXISTS (
          SELECT 1 FROM sys.columns 
          WHERE object_id = OBJECT_ID('dbo.notifications') 
            AND name = 'target_role' 
            AND max_length < 50
        )
        BEGIN
          ALTER TABLE dbo.notifications ALTER COLUMN target_role VARCHAR(50) NULL;
        END
      `);
    } catch (e) {
      console.log('Alter target_role column notice:', e.message);
    }

    // Update existing safety committee patrol notifications to SAFETY_COMMITTEE target_role
    try {
      await query(`
        UPDATE dbo.notifications
        SET target_role = 'SAFETY_COMMITTEE'
        WHERE target_role = 'ALL' AND (title LIKE N'%คปอ.%' OR message LIKE N'%สมาชิก คปอ.%');
      `);
    } catch (e) {
      console.log('Update safety committee notifications notice:', e.message);
    }

    // Ensure position 'Development' exists and 'ผู้จัดการระบบ (IT / Super Admin)' is updated
    try {
      await query(`
        UPDATE dbo.positions 
        SET name = 'Development', default_role = 'P4' 
        WHERE name = N'ผู้จัดการระบบ (IT / Super Admin)' OR (default_role = 'P4' AND name <> 'Development');

        IF NOT EXISTS (SELECT 1 FROM dbo.positions WHERE name = 'Development')
        BEGIN
          INSERT INTO dbo.positions (id, name, default_role, created_at)
          VALUES ('pos_06', 'Development', 'P4', '2025-01-01T00:00:00+07:00');
        END;

        UPDATE dbo.users 
        SET position = 'Development' 
        WHERE role = 'P4' OR position = N'ผู้จัดการระบบ (IT / Super Admin)';
      `);
      console.log('✅ ตรวจสอบและอัปเดตตำแหน่ง Development (P4) เรียบร้อย');
    } catch (e) {
      console.log('Position Development update notice:', e.message);
    }


    // Ensure department column exists in dbo.positions and drop single-column unique constraint on name
    try {
      await query(`
        IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.positions') AND name = 'department')
        BEGIN
          ALTER TABLE dbo.positions ADD department NVARCHAR(255) NULL;
        END

        DECLARE @sql NVARCHAR(MAX) = N'';
        SELECT @sql = @sql + N'ALTER TABLE dbo.positions DROP CONSTRAINT ' + QUOTENAME(kc.name) + N';'
        FROM sys.key_constraints kc
        JOIN sys.index_columns ic ON kc.parent_object_id = ic.object_id AND kc.unique_index_id = ic.index_id
        JOIN sys.columns c ON ic.object_id = c.object_id AND ic.column_id = c.column_id
        WHERE kc.parent_object_id = OBJECT_ID('dbo.positions')
          AND kc.type = 'UQ'
          AND c.name = 'name';
        IF LEN(@sql) > 0 EXEC sp_executesql @sql;
      `);
      console.log('✅ ตรวจสอบโครงสร้างตาราง dbo.positions เรียบร้อย');
    } catch (e) {
      console.log('Positions schema update notice:', e.message);
    }

    // Seed departments into dbo.departments if missing
    try {
      await query(`
        INSERT INTO dbo.departments (id, name, created_at)
        SELECT d.id, d.name, d.created_at
        FROM (VALUES
          ('dept_01', N'Continuous Improvement', '2025-01-01T00:00:00+07:00'),
          ('dept_02', N'Engineering', '2025-01-01T00:00:00+07:00'),
          ('dept_03', N'Finance Controlling', '2025-01-01T00:00:00+07:00'),
          ('dept_04', N'Finance Excellence Center', '2025-01-01T00:00:00+07:00'),
          ('dept_05', N'Human Resources', '2025-01-01T00:00:00+07:00'),
          ('dept_06', N'Logistics Office', '2025-01-01T00:00:00+07:00'),
          ('dept_07', N'Maintenance Admin', '2025-01-01T00:00:00+07:00'),
          ('dept_08', N'Maintenance Office', '2025-01-01T00:00:00+07:00'),
          ('dept_09', N'Maintenance Shopfloor', '2025-01-01T00:00:00+07:00'),
          ('dept_10', N'Plant Management', '2025-01-01T00:00:00+07:00'),
          ('dept_11', N'Procurement', '2025-01-01T00:00:00+07:00'),
          ('dept_12', N'Production 1 Mix', '2025-01-01T00:00:00+07:00'),
          ('dept_13', N'Production 1 Pac', '2025-01-01T00:00:00+07:00'),
          ('dept_14', N'Production 2 Mix', '2025-01-01T00:00:00+07:00'),
          ('dept_15', N'Production 2 Pac', '2025-01-01T00:00:00+07:00'),
          ('dept_16', N'Production Admin', '2025-01-01T00:00:00+07:00'),
          ('dept_17', N'Production Office', '2025-01-01T00:00:00+07:00'),
          ('dept_18', N'Production Sup', '2025-01-01T00:00:00+07:00'),
          ('dept_19', N'Quality Admin', '2025-01-01T00:00:00+07:00'),
          ('dept_20', N'Quality Office', '2025-01-01T00:00:00+07:00'),
          ('dept_21', N'Quality Shopfloor', '2025-01-01T00:00:00+07:00'),
          ('dept_22', N'Safety Health & Environment', '2025-01-01T00:00:00+07:00'),
          ('dept_23', N'Supply Planning', '2025-01-01T00:00:00+07:00'),
          ('dept_24', N'Utility Office', '2025-01-01T00:00:00+07:00'),
          ('dept_25', N'Utility Shopfloor', '2025-01-01T00:00:00+07:00'),
          ('dept_26', N'Warehouse Admin', '2025-01-01T00:00:00+07:00'),
          ('dept_27', N'Warehouse Office', '2025-01-01T00:00:00+07:00'),
          ('dept_28', N'Warehouse Shopfloor', '2025-01-01T00:00:00+07:00')
        ) AS d(id, name, created_at)
        WHERE NOT EXISTS (SELECT 1 FROM dbo.departments WHERE name = d.name);
      `);
      console.log('✅ ตรวจสอบและซิงค์ข้อมูลแผนก (Departments) 28 แผนกเรียบร้อย');
    } catch (e) {
      console.log('Departments seed notice:', e.message);
    }

    // Seed positions into dbo.positions if missing, or update department on existing
    try {
      await query(`
        INSERT INTO dbo.positions (id, name, default_role, department, created_at)
        SELECT p.id, p.name, p.default_role, p.department, p.created_at
        FROM (VALUES
          ('pos_001', N'CI Specialist', 'P1', N'Continuous Improvement', '2025-01-01T00:00:00+07:00'),
          ('pos_002', N'Project Draftman', 'P1', N'Engineering', '2025-01-01T00:00:00+07:00'),
          ('pos_003', N'Project Temporary', 'P1', N'Engineering', '2025-01-01T00:00:00+07:00'),
          ('pos_004', N'Process Engineer', 'P1', N'Engineering', '2025-01-01T00:00:00+07:00'),
          ('pos_005', N'Automation Engineer', 'P1', N'Engineering', '2025-01-01T00:00:00+07:00'),
          ('pos_006', N'Engineering Manager', 'P1', N'Engineering', '2025-01-01T00:00:00+07:00'),
          ('pos_007', N'Project Engineer', 'P1', N'Engineering', '2025-01-01T00:00:00+07:00'),
          ('pos_008', N'Controlling Analyst', 'P1', N'Finance Controlling', '2025-01-01T00:00:00+07:00'),
          ('pos_009', N'Plant Controller', 'P1', N'Finance Controlling', '2025-01-01T00:00:00+07:00'),
          ('pos_010', N'AP Specialist', 'P1', N'Finance Excellence Center', '2025-01-01T00:00:00+07:00'),
          ('pos_011', N'GL Lead', 'P1', N'Finance Excellence Center', '2025-01-01T00:00:00+07:00'),
          ('pos_012', N'FEC Manager', 'P1', N'Finance Excellence Center', '2025-01-01T00:00:00+07:00'),
          ('pos_013', N'Taxation Lead', 'P1', N'Finance Excellence Center', '2025-01-01T00:00:00+07:00'),
          ('pos_014', N'Plant HR Manager', 'P1', N'Human Resources', '2025-01-01T00:00:00+07:00'),
          ('pos_015', N'HR Supervisor', 'P1', N'Human Resources', '2025-01-01T00:00:00+07:00'),
          ('pos_016', N'Facility Officer', 'P1', N'Human Resources', '2025-01-01T00:00:00+07:00'),
          ('pos_017', N'ER&GA Lead', 'P1', N'Human Resources', '2025-01-01T00:00:00+07:00'),
          ('pos_018', N'Logistics Officer', 'P1', N'Logistics Office', '2025-01-01T00:00:00+07:00'),
          ('pos_019', N'Logistics Supervisor', 'P1', N'Logistics Office', '2025-01-01T00:00:00+07:00'),
          ('pos_020', N'Logistics Lead', 'P1', N'Logistics Office', '2025-01-01T00:00:00+07:00'),
          ('pos_021', N'Maintenance Administrator', 'P1', N'Maintenance Admin', '2025-01-01T00:00:00+07:00'),
          ('pos_022', N'Maintenance Supervisor', 'P1', N'Maintenance Office', '2025-01-01T00:00:00+07:00'),
          ('pos_023', N'Maintenance Leader', 'P1', N'Maintenance Shopfloor', '2025-01-01T00:00:00+07:00'),
          ('pos_024', N'Maintenance Technician', 'P1', N'Maintenance Shopfloor', '2025-01-01T00:00:00+07:00'),
          ('pos_025', N'Plant Manager', 'P1', N'Plant Management', '2025-01-01T00:00:00+07:00'),
          ('pos_026', N'Buyer', 'P1', N'Procurement', '2025-01-01T00:00:00+07:00'),
          ('pos_027', N'Category Buyer Team Lead', 'P1', N'Procurement', '2025-01-01T00:00:00+07:00'),
          ('pos_028', N'Category Buyer', 'P1', N'Procurement', '2025-01-01T00:00:00+07:00'),
          ('pos_029', N'Mixing Shift Leader', 'P1', N'Production 1 Mix', '2025-01-01T00:00:00+07:00'),
          ('pos_030', N'Process Operator - Mixing Machine Control', 'P1', N'Production 1 Mix', '2025-01-01T00:00:00+07:00'),
          ('pos_031', N'Support - Rework', 'P1', N'Production 1 Mix', '2025-01-01T00:00:00+07:00'),
          ('pos_032', N'Process Operator - Crane Control', 'P1', N'Production 1 Mix', '2025-01-01T00:00:00+07:00'),
          ('pos_033', N'Process Operator - Premix', 'P1', N'Production 1 Mix', '2025-01-01T00:00:00+07:00'),
          ('pos_034', N'Seasonal Support - Manual Pack', 'P1', N'Production 1 Mix', '2025-01-01T00:00:00+07:00'),
          ('pos_035', N'Packing Shift leader', 'P1', N'Production 1 Pac', '2025-01-01T00:00:00+07:00'),
          ('pos_036', N'Seasonal Support - Manual Pack', 'P1', N'Production 1 Pac', '2025-01-01T00:00:00+07:00'),
          ('pos_037', N'Packing Operator - Packing Machine Control', 'P1', N'Production 1 Pac', '2025-01-01T00:00:00+07:00'),
          ('pos_038', N'Packing Operator - Packing Material Preparation', 'P1', N'Production 1 Pac', '2025-01-01T00:00:00+07:00'),
          ('pos_039', N'Production Forklift Driver', 'P1', N'Production 1 Pac', '2025-01-01T00:00:00+07:00'),
          ('pos_040', N'Packing Operator - SAP Coding', 'P1', N'Production 1 Pac', '2025-01-01T00:00:00+07:00'),
          ('pos_041', N'Support - Palletizer', 'P1', N'Production 1 Pac', '2025-01-01T00:00:00+07:00'),
          ('pos_042', N'Packing Operator - Shipper Machine Control', 'P1', N'Production 1 Pac', '2025-01-01T00:00:00+07:00'),
          ('pos_043', N'Mixing Shift Leader', 'P1', N'Production 2 Mix', '2025-01-01T00:00:00+07:00'),
          ('pos_044', N'Process Operator - Crane Control', 'P1', N'Production 2 Mix', '2025-01-01T00:00:00+07:00'),
          ('pos_045', N'Process Operator - Mixing Machine Control', 'P1', N'Production 2 Mix', '2025-01-01T00:00:00+07:00'),
          ('pos_046', N'Process Operator - Premix', 'P1', N'Production 2 Mix', '2025-01-01T00:00:00+07:00'),
          ('pos_047', N'Process Operator - Mixed Transfer', 'P1', N'Production 2 Mix', '2025-01-01T00:00:00+07:00'),
          ('pos_048', N'Process Operator - Mixing dumping RW', 'P1', N'Production 2 Mix', '2025-01-01T00:00:00+07:00'),
          ('pos_049', N'Process Operator - Mixing bulk', 'P1', N'Production 2 Mix', '2025-01-01T00:00:00+07:00'),
          ('pos_050', N'Packing Operator - Packing Machine Control', 'P1', N'Production 2 Pac', '2025-01-01T00:00:00+07:00'),
          ('pos_051', N'Support - Packing Machine', 'P1', N'Production 2 Pac', '2025-01-01T00:00:00+07:00'),
          ('pos_052', N'Packing Operator - SAP Coding', 'P1', N'Production 2 Pac', '2025-01-01T00:00:00+07:00'),
          ('pos_053', N'Packing Shift leader', 'P1', N'Production 2 Pac', '2025-01-01T00:00:00+07:00'),
          ('pos_054', N'Support - Palletizer', 'P1', N'Production 2 Pac', '2025-01-01T00:00:00+07:00'),
          ('pos_055', N'Packing Operator - Packing Material Preparation', 'P1', N'Production 2 Pac', '2025-01-01T00:00:00+07:00'),
          ('pos_056', N'Production Forklift Driver', 'P1', N'Production 2 Pac', '2025-01-01T00:00:00+07:00'),
          ('pos_057', N'Process Operator - Crane Control', 'P1', N'Production 2 Pac', '2025-01-01T00:00:00+07:00'),
          ('pos_058', N'Production Administrator', 'P1', N'Production Admin', '2025-01-01T00:00:00+07:00'),
          ('pos_059', N'Production Manager', 'P1', N'Production Office', '2025-01-01T00:00:00+07:00'),
          ('pos_060', N'Production Engineer', 'P1', N'Production Office', '2025-01-01T00:00:00+07:00'),
          ('pos_061', N'Production Lead', 'P1', N'Production Sup', '2025-01-01T00:00:00+07:00'),
          ('pos_062', N'Quality Analyst (Document control)', 'P1', N'Quality Admin', '2025-01-01T00:00:00+07:00'),
          ('pos_063', N'Quality Supervisor', 'P1', N'Quality Office', '2025-01-01T00:00:00+07:00'),
          ('pos_064', N'Quality Manager', 'P1', N'Quality Office', '2025-01-01T00:00:00+07:00'),
          ('pos_065', N'Quality Assistant - Control', 'P1', N'Quality Shopfloor', '2025-01-01T00:00:00+07:00'),
          ('pos_066', N'Quality Assistant - Assurance', 'P1', N'Quality Shopfloor', '2025-01-01T00:00:00+07:00'),
          ('pos_067', N'SHE Manager', 'P1', N'Safety Health & Environment', '2025-01-01T00:00:00+07:00'),
          ('pos_068', N'SHE Specialist', 'P1', N'Safety Health & Environment', '2025-01-01T00:00:00+07:00'),
          ('pos_069', N'Internship', 'P1', N'Safety Health & Environment', '2025-01-01T00:00:00+07:00'),
          ('pos_070', N'Material & Ingredients Planner', 'P1', N'Supply Planning', '2025-01-01T00:00:00+07:00'),
          ('pos_071', N'Production Planning Scheduler', 'P1', N'Supply Planning', '2025-01-01T00:00:00+07:00'),
          ('pos_072', N'Planning & Logistic Manager', 'P1', N'Supply Planning', '2025-01-01T00:00:00+07:00'),
          ('pos_073', N'Plant Initiative Lead', 'P1', N'Supply Planning', '2025-01-01T00:00:00+07:00'),
          ('pos_074', N'MTD/NPD Specialist', 'P1', N'Supply Planning', '2025-01-01T00:00:00+07:00'),
          ('pos_075', N'Planning & Logistics Lead', 'P1', N'Supply Planning', '2025-01-01T00:00:00+07:00'),
          ('pos_076', N'Utility Team Lead', 'P1', N'Utility Office', '2025-01-01T00:00:00+07:00'),
          ('pos_077', N'Utility Technician', 'P1', N'Utility Shopfloor', '2025-01-01T00:00:00+07:00'),
          ('pos_078', N'Warehouse Administrator', 'P1', N'Warehouse Admin', '2025-01-01T00:00:00+07:00'),
          ('pos_079', N'Warehouse Officer', 'P1', N'Warehouse Admin', '2025-01-01T00:00:00+07:00'),
          ('pos_080', N'Warehouse Consultant', 'P1', N'Warehouse Office', '2025-01-01T00:00:00+07:00'),
          ('pos_081', N'Warehouse Forklift Driver', 'P1', N'Warehouse Shopfloor', '2025-01-01T00:00:00+07:00'),
          ('pos_082', N'Warehouse Operator', 'P1', N'Warehouse Shopfloor', '2025-01-01T00:00:00+07:00'),
          ('pos_083', N'Warehouse Administrator', 'P1', N'Warehouse Shopfloor', '2025-01-01T00:00:00+07:00'),
          ('pos_dev_01', N'Development', 'P4', N'Safety Health & Environment', '2025-01-01T00:00:00+07:00')
        ) AS p(id, name, default_role, department, created_at)
        WHERE NOT EXISTS (
          SELECT 1 FROM dbo.positions 
          WHERE name = p.name AND (department = p.department OR (department IS NULL AND p.department IS NULL))
        );

        -- Update department for any positions that have NULL department
        UPDATE pos
        SET pos.department = p.department
        FROM dbo.positions pos
        JOIN (VALUES
          ('pos_001', N'CI Specialist', 'P1', N'Continuous Improvement', '2025-01-01T00:00:00+07:00'),
          ('pos_002', N'Project Draftman', 'P1', N'Engineering', '2025-01-01T00:00:00+07:00'),
          ('pos_003', N'Project Temporary', 'P1', N'Engineering', '2025-01-01T00:00:00+07:00'),
          ('pos_004', N'Process Engineer', 'P1', N'Engineering', '2025-01-01T00:00:00+07:00'),
          ('pos_005', N'Automation Engineer', 'P1', N'Engineering', '2025-01-01T00:00:00+07:00'),
          ('pos_006', N'Engineering Manager', 'P1', N'Engineering', '2025-01-01T00:00:00+07:00'),
          ('pos_007', N'Project Engineer', 'P1', N'Engineering', '2025-01-01T00:00:00+07:00'),
          ('pos_008', N'Controlling Analyst', 'P1', N'Finance Controlling', '2025-01-01T00:00:00+07:00'),
          ('pos_009', N'Plant Controller', 'P1', N'Finance Controlling', '2025-01-01T00:00:00+07:00'),
          ('pos_010', N'AP Specialist', 'P1', N'Finance Excellence Center', '2025-01-01T00:00:00+07:00'),
          ('pos_011', N'GL Lead', 'P1', N'Finance Excellence Center', '2025-01-01T00:00:00+07:00'),
          ('pos_012', N'FEC Manager', 'P1', N'Finance Excellence Center', '2025-01-01T00:00:00+07:00'),
          ('pos_013', N'Taxation Lead', 'P1', N'Finance Excellence Center', '2025-01-01T00:00:00+07:00'),
          ('pos_014', N'Plant HR Manager', 'P1', N'Human Resources', '2025-01-01T00:00:00+07:00'),
          ('pos_015', N'HR Supervisor', 'P1', N'Human Resources', '2025-01-01T00:00:00+07:00'),
          ('pos_016', N'Facility Officer', 'P1', N'Human Resources', '2025-01-01T00:00:00+07:00'),
          ('pos_017', N'ER&GA Lead', 'P1', N'Human Resources', '2025-01-01T00:00:00+07:00'),
          ('pos_018', N'Logistics Officer', 'P1', N'Logistics Office', '2025-01-01T00:00:00+07:00'),
          ('pos_019', N'Logistics Supervisor', 'P1', N'Logistics Office', '2025-01-01T00:00:00+07:00'),
          ('pos_020', N'Logistics Lead', 'P1', N'Logistics Office', '2025-01-01T00:00:00+07:00'),
          ('pos_021', N'Maintenance Administrator', 'P1', N'Maintenance Admin', '2025-01-01T00:00:00+07:00'),
          ('pos_022', N'Maintenance Supervisor', 'P1', N'Maintenance Office', '2025-01-01T00:00:00+07:00'),
          ('pos_023', N'Maintenance Leader', 'P1', N'Maintenance Shopfloor', '2025-01-01T00:00:00+07:00'),
          ('pos_024', N'Maintenance Technician', 'P1', N'Maintenance Shopfloor', '2025-01-01T00:00:00+07:00'),
          ('pos_025', N'Plant Manager', 'P1', N'Plant Management', '2025-01-01T00:00:00+07:00'),
          ('pos_026', N'Buyer', 'P1', N'Procurement', '2025-01-01T00:00:00+07:00'),
          ('pos_027', N'Category Buyer Team Lead', 'P1', N'Procurement', '2025-01-01T00:00:00+07:00'),
          ('pos_028', N'Category Buyer', 'P1', N'Procurement', '2025-01-01T00:00:00+07:00'),
          ('pos_029', N'Mixing Shift Leader', 'P1', N'Production 1 Mix', '2025-01-01T00:00:00+07:00'),
          ('pos_030', N'Process Operator - Mixing Machine Control', 'P1', N'Production 1 Mix', '2025-01-01T00:00:00+07:00'),
          ('pos_031', N'Support - Rework', 'P1', N'Production 1 Mix', '2025-01-01T00:00:00+07:00'),
          ('pos_032', N'Process Operator - Crane Control', 'P1', N'Production 1 Mix', '2025-01-01T00:00:00+07:00'),
          ('pos_033', N'Process Operator - Premix', 'P1', N'Production 1 Mix', '2025-01-01T00:00:00+07:00'),
          ('pos_034', N'Seasonal Support - Manual Pack', 'P1', N'Production 1 Mix', '2025-01-01T00:00:00+07:00'),
          ('pos_035', N'Packing Shift leader', 'P1', N'Production 1 Pac', '2025-01-01T00:00:00+07:00'),
          ('pos_036', N'Seasonal Support - Manual Pack', 'P1', N'Production 1 Pac', '2025-01-01T00:00:00+07:00'),
          ('pos_037', N'Packing Operator - Packing Machine Control', 'P1', N'Production 1 Pac', '2025-01-01T00:00:00+07:00'),
          ('pos_038', N'Packing Operator - Packing Material Preparation', 'P1', N'Production 1 Pac', '2025-01-01T00:00:00+07:00'),
          ('pos_039', N'Production Forklift Driver', 'P1', N'Production 1 Pac', '2025-01-01T00:00:00+07:00'),
          ('pos_040', N'Packing Operator - SAP Coding', 'P1', N'Production 1 Pac', '2025-01-01T00:00:00+07:00'),
          ('pos_041', N'Support - Palletizer', 'P1', N'Production 1 Pac', '2025-01-01T00:00:00+07:00'),
          ('pos_042', N'Packing Operator - Shipper Machine Control', 'P1', N'Production 1 Pac', '2025-01-01T00:00:00+07:00'),
          ('pos_043', N'Mixing Shift Leader', 'P1', N'Production 2 Mix', '2025-01-01T00:00:00+07:00'),
          ('pos_044', N'Process Operator - Crane Control', 'P1', N'Production 2 Mix', '2025-01-01T00:00:00+07:00'),
          ('pos_045', N'Process Operator - Mixing Machine Control', 'P1', N'Production 2 Mix', '2025-01-01T00:00:00+07:00'),
          ('pos_046', N'Process Operator - Premix', 'P1', N'Production 2 Mix', '2025-01-01T00:00:00+07:00'),
          ('pos_047', N'Process Operator - Mixed Transfer', 'P1', N'Production 2 Mix', '2025-01-01T00:00:00+07:00'),
          ('pos_048', N'Process Operator - Mixing dumping RW', 'P1', N'Production 2 Mix', '2025-01-01T00:00:00+07:00'),
          ('pos_049', N'Process Operator - Mixing bulk', 'P1', N'Production 2 Mix', '2025-01-01T00:00:00+07:00'),
          ('pos_050', N'Packing Operator - Packing Machine Control', 'P1', N'Production 2 Pac', '2025-01-01T00:00:00+07:00'),
          ('pos_051', N'Support - Packing Machine', 'P1', N'Production 2 Pac', '2025-01-01T00:00:00+07:00'),
          ('pos_052', N'Packing Operator - SAP Coding', 'P1', N'Production 2 Pac', '2025-01-01T00:00:00+07:00'),
          ('pos_053', N'Packing Shift leader', 'P1', N'Production 2 Pac', '2025-01-01T00:00:00+07:00'),
          ('pos_054', N'Support - Palletizer', 'P1', N'Production 2 Pac', '2025-01-01T00:00:00+07:00'),
          ('pos_055', N'Packing Operator - Packing Material Preparation', 'P1', N'Production 2 Pac', '2025-01-01T00:00:00+07:00'),
          ('pos_056', N'Production Forklift Driver', 'P1', N'Production 2 Pac', '2025-01-01T00:00:00+07:00'),
          ('pos_057', N'Process Operator - Crane Control', 'P1', N'Production 2 Pac', '2025-01-01T00:00:00+07:00'),
          ('pos_058', N'Production Administrator', 'P1', N'Production Admin', '2025-01-01T00:00:00+07:00'),
          ('pos_059', N'Production Manager', 'P1', N'Production Office', '2025-01-01T00:00:00+07:00'),
          ('pos_060', N'Production Engineer', 'P1', N'Production Office', '2025-01-01T00:00:00+07:00'),
          ('pos_061', N'Production Lead', 'P1', N'Production Sup', '2025-01-01T00:00:00+07:00'),
          ('pos_062', N'Quality Analyst (Document control)', 'P1', N'Quality Admin', '2025-01-01T00:00:00+07:00'),
          ('pos_063', N'Quality Supervisor', 'P1', N'Quality Office', '2025-01-01T00:00:00+07:00'),
          ('pos_064', N'Quality Manager', 'P1', N'Quality Office', '2025-01-01T00:00:00+07:00'),
          ('pos_065', N'Quality Assistant - Control', 'P1', N'Quality Shopfloor', '2025-01-01T00:00:00+07:00'),
          ('pos_066', N'Quality Assistant - Assurance', 'P1', N'Quality Shopfloor', '2025-01-01T00:00:00+07:00'),
          ('pos_067', N'SHE Manager', 'P1', N'Safety Health & Environment', '2025-01-01T00:00:00+07:00'),
          ('pos_068', N'SHE Specialist', 'P1', N'Safety Health & Environment', '2025-01-01T00:00:00+07:00'),
          ('pos_069', N'Internship', 'P1', N'Safety Health & Environment', '2025-01-01T00:00:00+07:00'),
          ('pos_070', N'Material & Ingredients Planner', 'P1', N'Supply Planning', '2025-01-01T00:00:00+07:00'),
          ('pos_071', N'Production Planning Scheduler', 'P1', N'Supply Planning', '2025-01-01T00:00:00+07:00'),
          ('pos_072', N'Planning & Logistic Manager', 'P1', N'Supply Planning', '2025-01-01T00:00:00+07:00'),
          ('pos_073', N'Plant Initiative Lead', 'P1', N'Supply Planning', '2025-01-01T00:00:00+07:00'),
          ('pos_074', N'MTD/NPD Specialist', 'P1', N'Supply Planning', '2025-01-01T00:00:00+07:00'),
          ('pos_075', N'Planning & Logistics Lead', 'P1', N'Supply Planning', '2025-01-01T00:00:00+07:00'),
          ('pos_076', N'Utility Team Lead', 'P1', N'Utility Office', '2025-01-01T00:00:00+07:00'),
          ('pos_077', N'Utility Technician', 'P1', N'Utility Shopfloor', '2025-01-01T00:00:00+07:00'),
          ('pos_078', N'Warehouse Administrator', 'P1', N'Warehouse Admin', '2025-01-01T00:00:00+07:00'),
          ('pos_079', N'Warehouse Officer', 'P1', N'Warehouse Admin', '2025-01-01T00:00:00+07:00'),
          ('pos_080', N'Warehouse Consultant', 'P1', N'Warehouse Office', '2025-01-01T00:00:00+07:00'),
          ('pos_081', N'Warehouse Forklift Driver', 'P1', N'Warehouse Shopfloor', '2025-01-01T00:00:00+07:00'),
          ('pos_082', N'Warehouse Operator', 'P1', N'Warehouse Shopfloor', '2025-01-01T00:00:00+07:00'),
          ('pos_083', N'Warehouse Administrator', 'P1', N'Warehouse Shopfloor', '2025-01-01T00:00:00+07:00'),
          ('pos_dev_01', N'Development', 'P4', N'Safety Health & Environment', '2025-01-01T00:00:00+07:00')
        ) AS p(id, name, default_role, department, created_at)
        ON pos.name = p.name AND (pos.department IS NULL OR pos.department = '');
      `);
      console.log('✅ ตรวจสอบและซิงค์ข้อมูลตำแหน่ง (Positions) 84 ตำแหน่งเรียบร้อย');
    } catch (e) {
      console.log('Positions seed notice:', e.message);
    }

    // Seed default equipment categories (Extinguisher Types)
    try {
      await query(`
        IF NOT EXISTS (SELECT 1 FROM dbo.equipment_categories)
        BEGIN
          INSERT INTO dbo.equipment_categories (id, equipment_type, name, created_at)
          VALUES
            ('cat_01', 'EX', N'ผงเคมีแห้ง (Dry Chemical)', '2025-01-01T00:00:00+07:00'),
            ('cat_02', 'EX', N'ก๊าซคาร์บอนไดออกไซด์ (CO2)', '2025-01-01T00:00:00+07:00'),
            ('cat_03', 'EX', N'โฟม (Foam)', '2025-01-01T00:00:00+07:00'),
            ('cat_04', 'EX', N'สารสะอาดดับเพลิง (Clean Agent)', '2025-01-01T00:00:00+07:00'),
            ('cat_05', 'EX', N'เคมีเปียก (Wet Chemical)', '2025-01-01T00:00:00+07:00');
          PRINT 'Default equipment categories seeded';
        END;
      `);
    } catch (e) {
      console.log('Categories seed notice:', e.message);
    }

    // Seed default checklist items if empty
    try {
      await query(`
        IF NOT EXISTS (SELECT 1 FROM dbo.checklist_items)
        BEGIN
          INSERT INTO dbo.checklist_items (id, equipment_type, label, description, applicable_category, order_index, is_active, created_at)
          VALUES
            -- EX
            ('ex_code_tag', 'EX', N'ป้ายรหัสของอุปกรณ์ตรงกัน อุปกรณ์:สถานที่', N'รหัสอุปกรณ์บนตัวถังตรงกับป้ายบอกตำแหน่งที่ติดตั้ง', 'ALL', 1, 1, '2025-01-01T00:00:00+07:00'),
            ('ex_pressure', 'EX', N'เกจวัดแรงดัน (เกจชี้อยู่ในแถบสีเขียวปกติ)', N'เข็มชี้อยู่ในช่วงที่กำหนด ไม่ตกและไม่เกิน', 'DRY_CHEMICAL', 2, 1, '2025-01-01T00:00:00+07:00'),
            ('ex_weight', 'EX', N'น้ำหนักถัง (ตรงตามเกณฑ์มาตรฐานที่ระบุ)', N'น้ำหนักสารดับเพลิงอยู่ในเกณฑ์มาตรฐาน ชั่งตรวจเช็คน้ำหนักตามรอบ', 'CO2', 3, 1, '2025-01-01T00:00:00+07:00'),
            ('ex_body', 'EX', N'สภาพตัวถังภายนอก (ไม่ผุกร่อน ไม่บวม ไม่บุบ ไม่เป็นสนิม)', N'ตัวถังและสีสมบูรณ์ ไม่ผุพัง', 'ALL', 4, 1, '2025-01-01T00:00:00+07:00'),
            ('ex_pin_seal', 'EX', N'สลักนิรภัยและซีลล็อก (อยู่ในสภาพเรียบร้อย ไม่หลุด/ชำรุด)', N'สลักล็อกแน่นหนา มีซีลพลาสติกล็อกครบถ้วน', 'ALL', 5, 1, '2025-01-01T00:00:00+07:00'),
            ('ex_hose', 'EX', N'สายฉีดและหัวฉีด (ไม่แตกร้าว ไม่ฉีกขาด ไม่อุดตัน)', N'สายยางยืดหยุ่นดี ไม่มีฝุ่นหรือแมลงอุดตันในหัวฉีด', 'ALL', 6, 1, '2025-01-01T00:00:00+07:00'),
            ('ex_label', 'EX', N'ป้ายกำกับและวิธีการใช้งาน (ชัดเจน อ่านง่าย ไม่หลุดลอก)', N'แสดงประเภทเพลิง Class A, B, C, K ชัดเจน', 'ALL', 7, 1, '2025-01-01T00:00:00+07:00'),
            ('ex_access', 'EX', N'จุดติดตั้งและสิ่งกีดขวาง (เข้าถึงสะดวก ไม่มีสิ่งของบัง)', N'ไม่มีโต๊ะ ลัง หรือสิ่งของวางกีดขวางในระยะ 1 เมตร', 'ALL', 8, 1, '2025-01-01T00:00:00+07:00'),
            -- FHC
            ('fhc_code_tag', 'FHC', N'ป้ายรหัสของอุปกรณ์ตรงกัน อุปกรณ์:สถานที่', N'รหัสอุปกรณ์บนตู้ตรงกับป้ายบอกตำแหน่งที่ติดตั้ง', 'ALL', 1, 1, '2025-01-01T00:00:00+07:00'),
            ('fhc_glass', 'FHC', N'กระจกและบานตู้ (ไม่แตก ปิดสนิท กุญแจ/ตัวล็อกเปิดได้ปกติ)', N'บานตู้เปิด-ปิดได้สะดวก กระจกใส ไม่แตกร้าว', 'ALL', 2, 1, '2025-01-01T00:00:00+07:00'),
            ('fhc_valve', 'FHC', N'ข้อต่อและวาล์วควบคุมน้ำ (ไม่รั่วซึม เปิด-ปิดสะดวก ไม่ฝืด)', N'วาล์วน้ำไม่หยด ไม่รั่วซึม หมุนได้ปกติ', 'ALL', 3, 1, '2025-01-01T00:00:00+07:00'),
            ('fhc_hose', 'FHC', N'สายส่งน้ำดับเพลิง (พับทบเรียบร้อย สภาพดี ไม่เปื่อย/ฉีกขาด)', N'สายผ้าใบแห้งสนิท พับเก็บอย่างถูกต้อง', 'ALL', 4, 1, '2025-01-01T00:00:00+07:00'),
            ('fhc_nozzle', 'FHC', N'หัวฉีดปรับฝอย (หมุนปรับม่านน้ำและปิด-เปิดได้คล่องตัว)', N'หัวฉีดทองเหลืองหรืออัลลอยด์ทำงานได้เต็มประสิทธิภาพ', 'ALL', 5, 1, '2025-01-01T00:00:00+07:00'),
            ('fhc_f_wrench', 'FHC', N'มีประแจ F และเลขตรงกับตู้', N'มีประแจขันวาล์ว (ประแจ F) แขวนอยู่ภายในตู้ และระบุหมายเลขตรงกับหมายเลขตู้', 'ALL', 6, 1, '2025-01-01T00:00:00+07:00'),
            ('fhc_access', 'FHC', N'พื้นที่ด้านหน้าตู้ (โล่ง ไม่มีสิ่งของวางกีดขวาง)', N'พื้นที่หน้าตู้ระยะ 1 เมตรไม่มีสิ่งกีดขวางการปฏิบัติงาน', 'ALL', 7, 1, '2025-01-01T00:00:00+07:00'),
            -- FH
            ('fh_code_tag', 'FH', N'ป้ายรหัสของอุปกรณ์ตรงกัน อุปกรณ์:สถานที่', N'รหัสอุปกรณ์บนตู้ตรงกับป้ายบอกตำแหน่งที่ติดตั้ง', 'ALL', 1, 1, '2025-01-01T00:00:00+07:00'),
            ('fh_body', 'FH', N'สภาพตู้ภายนอก (สะอาด สีแดงไม่ลอก บานพับแข็งแรง)', N'ตู้เหล็กอบสีแดง ไม่มีสนิม บานพับไม่ตก', 'ALL', 2, 1, '2025-01-01T00:00:00+07:00'),
            ('fh_reel', 'FH', N'ม้วนสายส่งน้ำ/แร็คหมุน (ม้วนเก็บเรียบร้อย หมุนจ่ายสายคล่องตัว)', N'ล้อม้วนสายหมุนได้ลื่น ไม่ติดขัด', 'ALL', 3, 1, '2025-01-01T00:00:00+07:00'),
            ('fh_hose_seal', 'FH', N'สภาพสายส่งน้ำและข้อต่อ (ยางไม่แห้งกรอบ ปลอกยึดแน่นหนา)', N'สายไม่แตกลายงา ข้อต่อสวมเร็วล็อคแน่น', 'ALL', 4, 1, '2025-01-01T00:00:00+07:00'),
            ('fh_main_valve', 'FH', N'วาล์วน้ำหลัก (ไม่ฝืด ไม่พบน้ำรั่วซึมตลอดเวลา)', N'วาล์ว Angle Valve เปิด-ปิดได้ปกติ ไม่ซึม', 'ALL', 5, 1, '2025-01-01T00:00:00+07:00'),
            ('fh_gasket', 'FH', N'ปะเก็นยางข้อต่อ (ยืดหยุ่นดี ไม่เปื่อยยุ่ย)', N'ปะเก็นยางโอริงอยู่ครบ ไม่กรอบแตก', 'ALL', 6, 1, '2025-01-01T00:00:00+07:00'),
            ('fh_f_wrench', 'FH', N'มีประแจ F และเลขตรงกับตู้', N'มีประแจขันวาล์ว (ประแจ F) แขวนอยู่ภายในตู้ และระบุหมายเลขตรงกับหมายเลขตู้', 'ALL', 7, 1, '2025-01-01T00:00:00+07:00'),
            -- HD
            ('hd_code_tag', 'HD', N'ป้ายรหัสของอุปกรณ์ตรงกัน อุปกรณ์:สถานที่', N'รหัสอุปกรณ์ตรงกับป้ายบอกตำแหน่งที่ติดตั้ง', 'ALL', 1, 1, '2025-01-01T00:00:00+07:00'),
            ('hd_cap', 'HD', N'ฝาครอบเกลียวและโซ่คล้อง (มีครบถ้วน ยึดแน่น ไม่สูญหาย)', N'ฝาครอบปิดแน่น ป้องกันเศษขยะและสิ่งแปลกปลอม', 'ALL', 2, 1, '2025-01-01T00:00:00+07:00'),
            ('hd_thread', 'HD', N'เกลียวทางเข้า-ออกน้ำ (เกลียวสมบูรณ์ ไม่หวาน ไม่บุบสลาย)', N'เกลียวสะอาด สามารถต่อกับสายดับเพลิงได้ทันที', 'ALL', 3, 1, '2025-01-01T00:00:00+07:00'),
            ('hd_valve', 'HD', N'วาล์วเปิด-ปิดน้ำ (เปิด-ปิดคล่องตัว ไม่ติดตาย ไม่รั่วซึม)', N'สามารถขันเปิด-ปิดน้ำประปาดับเพลิงได้', 'ALL', 4, 1, '2025-01-01T00:00:00+07:00'),
            ('hd_paint_sign', 'HD', N'การทาสีและเครื่องหมายเตือน (สีแดงสดใส มีป้ายเตือนห้ามจอดรถขวาง)', N'สังเกตเห็นได้ง่ายในเวลากลางวันและกลางคืน', 'ALL', 5, 1, '2025-01-01T00:00:00+07:00'),
            ('hd_base', 'HD', N'ตัวเรือนและฐานรากคอนกรีต (มั่นคงแข็งแรง ไม่แตกร้าวหรือทรุดตัว)', N'ติดตั้งยึดติดพื้นมั่นคง ไม่เอียงหรือโยกคลอน', 'ALL', 6, 1, '2025-01-01T00:00:00+07:00'),
            ('hd_clearance', 'HD', N'รัศมีโดยรอบหัวดับเพลิง (ระยะ 1-3 เมตร โล่งแจ้ง ไม่มีสิ่งกีดขวาง)', N'รถดับเพลิงสามารถเข้าเทียบและต่อสายได้สะดวกรวดเร็ว', 'ALL', 7, 1, '2025-01-01T00:00:00+07:00'),
            -- FDC
            ('fdc_code_tag', 'FDC', N'ป้ายรหัสของอุปกรณ์ตรงกัน อุปกรณ์:สถานที่', N'รหัสอุปกรณ์ตรงกับป้ายบอกตำแหน่งที่ติดตั้ง', 'ALL', 1, 1, '2025-01-01T00:00:00+07:00'),
            ('fdc_cap', 'FDC', N'ฝาปิดและโซ่คล้อง (มีฝาปิดป้องกันสิ่งแปลกปลอม โซ่คล้องยึดแน่น)', N'ฝาปิดครบถ้วน ป้องกันเศษหิน ดิน หรือสิ่งอุดตันในท่อ', 'ALL', 2, 1, '2025-01-01T00:00:00+07:00'),
            ('fdc_thread', 'FDC', N'เกลียวข้อต่อรับน้ำ (เกลียวสมบูรณ์ ไม่บุบสลาย ไม่หวาน)', N'เกลียวและเขี้ยวข้อต่อสวมเร็วอยู่ในสภาพสมบูรณ์ พร้อมต่อสายส่งน้ำ', 'ALL', 3, 1, '2025-01-01T00:00:00+07:00'),
            ('fdc_clapper', 'FDC', N'ลิ้นกันกลับ/เช็ควาล์ว (Clapper Valve หมุน/ปิดเปิดได้คล่อง ไม่ติดขัด)', N'ลิ้นเปิด-ปิดทางเดียวทำงานได้ปกติ ไม่ติดขัด น้ำไม่ไหลย้อนกลับ', 'ALL', 4, 1, '2025-01-01T00:00:00+07:00'),
            ('fdc_gasket', 'FDC', N'ปะเก็นยางข้อต่อ (ยืดหยุ่นดี ไม่เปื่อยยุ่ย ไม่แตกลายงา)', N'ปะเก็นยางอยู่ครบถ้วน ป้องกันน้ำรั่วซึมขณะอัดแรงดัน', 'ALL', 5, 1, '2025-01-01T00:00:00+07:00'),
            ('fdc_sign', 'FDC', N'ป้ายสัญลักษณ์และบอกประเภทระบบ (ชัดเจน ไม่หลุดลอก)', N'มีป้ายระบุ FDC สำหรับระบบสปริงเกลอร์ (Auto Sprinkler) หรือสายฉีด (Standpipe)', 'ALL', 6, 1, '2025-01-01T00:00:00+07:00'),
            ('fdc_clearance', 'FDC', N'ทางเข้าถึงและพื้นที่โดยรอบ (ระยะ 1-3 เมตร โล่งแจ้ง ไม่มีสิ่งกีดขวาง)', N'รถดับเพลิงสามารถเข้าเทียบและต่อสายส่งน้ำเข้าอาคารได้ทันที', 'ALL', 7, 1, '2025-01-01T00:00:00+07:00');
          PRINT 'Default checklist items seeded';
        END;
      `);
    } catch (e) {
      console.log('Checklists seed notice:', e.message);
    }


    // Ensure monthly reset is checked on server boot (self-healing for cold starts)
    try {
      await checkAndRunMonthlyReset();
    } catch (resetErr) {
      console.warn('⚠️ ไม่สามารถตรวจสอบรอบประจำเดือนตอนเริ่มต้นระบบได้:', resetErr.message);
    }

    // Start background cron jobs
    startScheduler();

    app.listen(PORT, () => {
      console.log(`\n============================================================`);
      console.log(`✨ SHE System Azure SQL API รันอยู่ที่: http://localhost:${PORT}`);
      console.log(`📡 Health Check URL: http://localhost:${PORT}/api/health`);
      console.log(`💾 ฐานข้อมูลเป้าหมาย: Microsoft Azure SQL Database`);
      console.log(`============================================================\n`);
    });
  } catch (err) {
    console.error('❌ ไม่สามารถเริ่มต้นเซิร์ฟเวอร์ได้:', err);
    process.exit(1);
  }
}

start();

export default app;
