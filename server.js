 const express = require('express');
const Database = require('better-sqlite3');
const path = require('path');
const crypto = require('crypto');

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ==================== DATABASE SETUP ====================
const DB_PATH = './vector-classes.db';
const db = new Database(DB_PATH);

db.exec(`
  CREATE TABLE IF NOT EXISTS teacher (
    id INTEGER PRIMARY KEY,
    username TEXT UNIQUE,
    password_hash TEXT,
    name TEXT
  );
  CREATE TABLE IF NOT EXISTS students (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    student_code TEXT UNIQUE,
    name TEXT,
    parent_name TEXT,
    mobile TEXT,
    class_name TEXT,
    admission_date TEXT,
    monthly_fee INTEGER DEFAULT 500,
    status TEXT DEFAULT 'active',
    address TEXT
  );
  CREATE TABLE IF NOT EXISTS fees (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    student_id INTEGER,
    year INTEGER,
    month INTEGER,
    amount INTEGER DEFAULT 500,
    paid_amount INTEGER DEFAULT 0,
    status TEXT DEFAULT 'pending',
    UNIQUE(student_id, year, month)
  );
  CREATE TABLE IF NOT EXISTS payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    student_id INTEGER,
    amount INTEGER,
    method TEXT,
    payment_date TEXT,
    note TEXT,
    receipt_no TEXT UNIQUE
  );
`);

function hashPassword(pw) {
  return crypto.createHash('sha256').update(pw + '::VC_SALT_2024').digest('hex');
}

// Teacher auto-setup
const username = 'mukeshyadav';
const passwordHash = hashPassword('Mukesh@2024');
const name = 'Mukesh Yadav';
db.prepare('DELETE FROM teacher').run();
db.prepare('INSERT INTO teacher (username, password_hash, name) VALUES (?, ?, ?)')
  .run(username, passwordHash, name);

// Auto monthly fees
function generateMonthlyFees() {
  const curYear = new Date().getFullYear();
  const curMonth = new Date().getMonth() + 1;
  const students = db.prepare("SELECT id, admission_date FROM students WHERE status='active'").all();
  const insert = db.prepare(`
    INSERT OR IGNORE INTO fees (student_id, year, month, amount, paid_amount, status)
    VALUES (?, ?, ?, 500, 0, ?)
  `);

  for (const s of students) {
    if (!s.admission_date) continue;
    const [y, m] = s.admission_date.split('-').map(Number);
    for (let year = y; year <= curYear; year++) {
      for (let month = 1; month <= 12; month++) {
        if (year === y && month < m) continue;
        if (year > curYear) continue;
        if (year === curYear && month > curMonth + 1) continue;
        const isUpcoming = (year > curYear) || (year === curYear && month > curMonth);
        insert.run(s.id, year, month, isUpcoming ? 'upcoming' : 'pending');
      }
    }
  }
}

function recomputeStatuses() {
  const curYear = new Date().getFullYear();
  const curMonth = new Date().getMonth() + 1;
  const rows = db.prepare('SELECT * FROM fees').all();
  const upd = db.prepare('UPDATE fees SET status=? WHERE id=?');
  for (const f of rows) {
    let st;
    if (f.paid_amount >= f.amount) st = 'paid';
    else if (f.paid_amount > 0) st = 'partial';
    else st = (f.year > curYear || (f.year === curYear && f.month > curMonth)) ? 'upcoming' : 'pending';
    if (st !== f.status) upd.run(st, f.id);
  }
}

generateMonthlyFees();
recomputeStatuses();

// ==================== API ROUTES ====================

app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {};
  const hash = hashPassword(password || '');
  const teacher = db.prepare('SELECT * FROM teacher WHERE username = ? AND password_hash = ?')
    .get((username || '').toLowerCase(), hash);
  if (!teacher) return res.status(401).json({ error: 'Invalid username or password' });
  res.json({ success: true, teacher: { name: teacher.name, username: teacher.username } });
});

app.post('/api/students', (req, res) => {
  const { name, parent_name, mobile, class_name, admission_date, address } = req.body || {};
  if (!name || !mobile || !admission_date) {
    return res.status(400).json({ error: 'Name, mobile and admission date are required.' });
  }
  const year = admission_date.slice(0, 4);
  const last = db.prepare('SELECT student_code FROM students WHERE student_code LIKE ? ORDER BY student_code DESC LIMIT 1').get(`VC-${year}-%`);
  let seq = 1;
  if (last) seq = parseInt(last.student_code.split('-')[2]) + 1;
  const student_code = `VC-${year}-${String(seq).padStart(4, '0')}`;

  const info = db.prepare(`
    INSERT INTO students (student_code, name, parent_name, mobile, class_name, admission_date, address)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(student_code, name.trim(), parent_name || null, mobile.trim(), class_name || null, admission_date, address || null);

  generateMonthlyFees();
  recomputeStatuses();

  res.json({ id: info.lastInsertRowid, student_code });
});

app.get('/api/students', (req, res) => {
  const students = db.prepare(`
    SELECT s.*,
    (SELECT COALESCE(SUM(amount),0) - COALESCE(SUM(paid_amount),0) FROM fees WHERE student_id = s.id) as pending
    FROM students s ORDER BY s.id DESC
  `).all();
  res.json({ students });
});

app.post('/api/fee-check', (req, res) => {
  const { studentCode, mobile } = req.body || {};
  if (!studentCode || !mobile) return res.status(400).json({ error: 'Student ID and mobile are required.' });

  const student = db.prepare('SELECT * FROM students WHERE student_code = ? AND mobile = ?')
    .get(studentCode.trim().toUpperCase(), mobile.trim());
  if (!student) return res.status(404).json({ error: 'Student record not found. Please check your details.' });

  const fees = db.prepare('SELECT * FROM fees WHERE student_id = ? ORDER BY year, month').all(student.id);
  const payments = db.prepare('SELECT * FROM payments WHERE student_id = ? ORDER BY payment_date DESC').all(student.id);

  const total = fees.reduce((s, f) => s + f.amount, 0);
  const paid = fees.reduce((s, f) => s + f.paid_amount, 0);

  res.json({
    student: {
      name: student.name,
      studentCode: student.student_code,
      className: student.class_name,
      admissionDate: student.admission_date
    },
    fees,
    payments,
    summary: { total, paid, pending: total - paid }
  });
});

app.post('/api/pay-clear/:studentId', (req, res) => {
  const studentId = Number(req.params.studentId);
  const { amount, method, note } = req.body || {};
  const amt = Number(amount);
  if (!amt || amt <= 0) return res.status(400).json({ error: 'Invalid amount' });

  const unpaid = db.prepare(`
    SELECT * FROM fees WHERE student_id = ? AND status IN ('pending', 'partial')
    ORDER BY year, month
  `).all(studentId);

  const totalDue = unpaid.reduce((s, f) => s + (f.amount - f.paid_amount), 0);
  if (amt > totalDue) return res.status(400).json({ error: `Amount exceeds outstanding (₹${totalDue}).` });

  let remaining = amt;
  const receiptNo = 'RCP-' + Date.now();

  const tx = db.transaction(() => {
    for (const f of unpaid) {
      if (remaining <= 0) break;
      const due = f.amount - f.paid_amount;
      const take = Math.min(due, remaining);
      db.prepare('UPDATE fees SET paid_amount = paid_amount + ? WHERE id = ?').run(take, f.id);
      remaining -= take;
    }
    db.prepare(`
      INSERT INTO payments (student_id, amount, method, payment_date, note, receipt_no)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(studentId, amt, method || 'cash', new Date().toISOString().slice(0, 10), note || null, receiptNo);
    recomputeStatuses();
  });

  tx();
  res.json({ ok: true, receipt_no: receiptNo });
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`✅ Server running on port ${PORT}`);
});
