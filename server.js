 const express = require('express');
const Database = require('better-sqlite3');
const path = require('path');
const crypto = require('crypto');

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const DB_PATH = './vector-classes.db';
const db = new Database(DB_PATH);

db.exec(`
  CREATE TABLE IF NOT EXISTS teacher (id INTEGER PRIMARY KEY, username TEXT UNIQUE, password_hash TEXT, name TEXT);
  CREATE TABLE IF NOT EXISTS batches (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, subject TEXT, teacher TEXT, schedule TEXT);
  CREATE TABLE IF NOT EXISTS students (id INTEGER PRIMARY KEY AUTOINCREMENT, student_code TEXT UNIQUE, name TEXT, parent_name TEXT, mobile TEXT, class_name TEXT, batch_id INTEGER, admission_date TEXT, monthly_fee INTEGER DEFAULT 500, status TEXT DEFAULT 'active', address TEXT);
  CREATE TABLE IF NOT EXISTS fees (id INTEGER PRIMARY KEY AUTOINCREMENT, student_id INTEGER, year INTEGER, month INTEGER, amount INTEGER DEFAULT 500, paid_amount INTEGER DEFAULT 0, status TEXT DEFAULT 'pending', UNIQUE(student_id, year, month));
  CREATE TABLE IF NOT EXISTS payments (id INTEGER PRIMARY KEY AUTOINCREMENT, student_id INTEGER, amount INTEGER, method TEXT, payment_date TEXT, note TEXT, receipt_no TEXT UNIQUE);
  CREATE TABLE IF NOT EXISTS attendance (id INTEGER PRIMARY KEY AUTOINCREMENT, student_id INTEGER, batch_id INTEGER, date TEXT, status TEXT, UNIQUE(student_id, date));
  CREATE TABLE IF NOT EXISTS exams (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, batch_id INTEGER, subject TEXT, max_marks INTEGER DEFAULT 100, exam_date TEXT);
  CREATE TABLE IF NOT EXISTS results (id INTEGER PRIMARY KEY AUTOINCREMENT, exam_id INTEGER, student_id INTEGER, marks INTEGER, UNIQUE(exam_id, student_id));
  CREATE TABLE IF NOT EXISTS activities (id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, details TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
`);

function hashPassword(pw) {
  return crypto.createHash('sha256').update(pw + '::VC_SALT_2024').digest('hex');
}

db.prepare('DELETE FROM teacher').run();
db.prepare('INSERT INTO teacher (username, password_hash, name) VALUES (?, ?, ?)')
  .run('mukeshyadav', hashPassword('Mukesh@2024'), 'Mukesh Yadav');

function logActivity(actor, action, details = '') {
  db.prepare('INSERT INTO activities (actor, action, details) VALUES (?, ?, ?)').run(actor, action, details || '');
}

function generateMonthlyFees() {
  const curYear = new Date().getFullYear();
  const curMonth = new Date().getMonth() + 1;
  const students = db.prepare("SELECT id, admission_date FROM students WHERE status='active'").all();
  const insert = db.prepare(`INSERT OR IGNORE INTO fees (student_id, year, month, amount, paid_amount, status) VALUES (?, ?, ?, 500, 0, ?)`);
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

app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {};
  const hash = hashPassword(password || '');
  const teacher = db.prepare('SELECT * FROM teacher WHERE username = ? AND password_hash = ?').get((username || '').toLowerCase(), hash);
  if (!teacher) return res.status(401).json({ error: 'Invalid username or password' });
  res.json({ success: true, teacher: { name: teacher.name, username: teacher.username } });
});

app.get('/api/dashboard', (req, res) => {
  const totalStudents = db.prepare('SELECT COUNT(*) as c FROM students').get().c;
  const activeStudents = db.prepare("SELECT COUNT(*) as c FROM students WHERE status='active'").get().c;
  const todayStr = new Date().toISOString().slice(0, 10);
  const todayAttendance = db.prepare("SELECT COUNT(*) as c FROM attendance WHERE date=? AND status='present'").get(todayStr).c;
  const totalCollected = db.prepare('SELECT COALESCE(SUM(amount),0) as s FROM payments').get().s;
  const totalPending = db.prepare('SELECT COALESCE(SUM(amount - paid_amount),0) as s FROM fees').get().s;
  const recentAdmissions = db.prepare('SELECT id, student_code, name, admission_date, class_name FROM students ORDER BY admission_date DESC, id DESC LIMIT 5').all();
  const recentActivities = db.prepare('SELECT actor, action, details, created_at FROM activities ORDER BY id DESC LIMIT 8').all();
  res.json({ stats: { totalStudents, activeStudents, todayAttendance, totalCollected, totalPending }, recentAdmissions, recentActivities });
});

app.get('/api/students', (req, res) => {
  const search = (req.query.search || '').toString().trim().toLowerCase();
  let students;
  if (search) {
    students = db.prepare(`SELECT s.*, b.name as batch_name, (SELECT COALESCE(SUM(amount),0) - COALESCE(SUM(paid_amount),0) FROM fees WHERE student_id = s.id) as pending FROM students s LEFT JOIN batches b ON b.id = s.batch_id WHERE LOWER(s.name) LIKE ? OR LOWER(s.student_code) LIKE ? OR s.mobile LIKE ? ORDER BY s.id DESC`).all(`%${search}%`, `%${search}%`, `%${search}%`);
  } else {
    students = db.prepare(`SELECT s.*, b.name as batch_name, (SELECT COALESCE(SUM(amount),0) - COALESCE(SUM(paid_amount),0) FROM fees WHERE student_id = s.id) as pending FROM students s LEFT JOIN batches b ON b.id = s.batch_id ORDER BY s.id DESC`).all();
  }
  res.json({ students });
});

app.post('/api/students', (req, res) => {
  const { name, parent_name, mobile, class_name, batch_id, admission_date, address } = req.body || {};
  if (!name || !mobile || !admission_date) return res.status(400).json({ error: 'Name, mobile and admission date are required.' });
  const year = admission_date.slice(0, 4);
  const last = db.prepare('SELECT student_code FROM students WHERE student_code LIKE ? ORDER BY student_code DESC LIMIT 1').get(`VC-${year}-%`);
  let seq = 1;
  if (last) seq = parseInt(last.student_code.split('-')[2]) + 1;
  const student_code = `VC-${year}-${String(seq).padStart(4, '0')}`;
  const info = db.prepare(`INSERT INTO students (student_code, name, parent_name, mobile, class_name, batch_id, admission_date, address) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(student_code, name.trim(), parent_name || null, mobile.trim(), class_name || null, batch_id || null, admission_date, address || null);
  generateMonthlyFees(); recomputeStatuses();
  logActivity('teacher', 'Added student', `${name} (${student_code})`);
  res.json({ id: info.lastInsertRowid, student_code });
});

app.put('/api/students/:id', (req, res) => {
  const id = Number(req.params.id);
  const { name, parent_name, mobile, class_name, batch_id, admission_date, status, address } = req.body;
  db.prepare(`UPDATE students SET name=?, parent_name=?, mobile=?, class_name=?, batch_id=?, admission_date=?, status=?, address=? WHERE id=?`).run(name, parent_name || null, mobile, class_name || null, batch_id || null, admission_date, status || 'active', address || null, id);
  logActivity('teacher', 'Edited student', `${name}`);
  res.json({ ok: true });
});

app.delete('/api/students/:id', (req, res) => {
  const id = Number(req.params.id);
  const s = db.prepare('SELECT name FROM students WHERE id=?').get(id);
  db.prepare('DELETE FROM fees WHERE student_id=?').run(id);
  db.prepare('DELETE FROM payments WHERE student_id=?').run(id);
  db.prepare('DELETE FROM attendance WHERE student_id=?').run(id);
  db.prepare('DELETE FROM results WHERE student_id=?').run(id);
  db.prepare('DELETE FROM students WHERE id=?').run(id);
  logActivity('teacher', 'Deleted student', s ? s.name : `id=${id}`);
  res.json({ ok: true });
});

app.post('/api/fee-check', (req, res) => {
  const { studentCode, mobile } = req.body || {};
  if (!studentCode || !mobile) return res.status(400).json({ error: 'Student ID and mobile are required.' });
  const student = db.prepare('SELECT * FROM students WHERE student_code=? AND mobile=?').get(studentCode.trim().toUpperCase(), mobile.trim());
  if (!student) return res.status(404).json({ error: 'Student record not found. Please check your details.' });
  const fees = db.prepare('SELECT * FROM fees WHERE student_id=? ORDER BY year, month').all(student.id);
  const payments = db.prepare('SELECT * FROM payments WHERE student_id=? ORDER BY payment_date DESC').all(student.id);
  const batch = student.batch_id ? db.prepare('SELECT name FROM batches WHERE id=?').get(student.batch_id) : null;
  const total = fees.reduce((s, f) => s + f.amount, 0);
  const paid = fees.reduce((s, f) => s + f.paid_amount, 0);
  res.json({ student: { name: student.name, studentCode: student.student_code, className: student.class_name, batch: batch ? batch.name : null, admissionDate: student.admission_date }, fees, payments, summary: { total, paid, pending: total - paid } });
});

app.post('/api/pay-clear/:studentId', (req, res) => {
  const studentId = Number(req.params.studentId);
  const { amount, method, note } = req.body || {};
  const amt = Number(amount);
  if (!amt || amt <= 0) return res.status(400).json({ error: 'Invalid amount' });
  const unpaid = db.prepare(`SELECT * FROM fees WHERE student_id=? AND status IN ('pending','partial') ORDER BY year, month`).all(studentId);
  const totalDue = unpaid.reduce((s, f) => s + (f.amount - f.paid_amount), 0);
  if (amt > totalDue) return res.status(400).json({ error: `Amount exceeds outstanding (₹${totalDue}).` });
  let remaining = amt;
  const receiptNo = 'RCP-' + Date.now();
  const tx = db.transaction(() => {
    for (const f of unpaid) {
      if (remaining <= 0) break;
      const due = f.amount - f.paid_amount;
      const take = Math.min(due, remaining);
      db.prepare('UPDATE fees SET paid_amount = paid_amount + ? WHERE id=?').run(take, f.id);
      remaining -= take;
    }
    db.prepare(`INSERT INTO payments (student_id, amount, method, payment_date, note, receipt_no) VALUES (?,?,?,?,?,?)`).run(studentId, amt, method || 'cash', new Date().toISOString().slice(0, 10), note || null, receiptNo);
    recomputeStatuses();
  });
  tx();
  const s = db.prepare('SELECT name FROM students WHERE id=?').get(studentId);
  logActivity('teacher', 'PAY CLEAR', `${s ? s.name : ''} paid ₹${amt} (${receiptNo})`);
  res.json({ ok: true, receipt_no: receiptNo });
});

app.get('/api/batches', (req, res) => {
  const batches = db.prepare(`SELECT b.*, (SELECT COUNT(*) FROM students WHERE batch_id = b.id) as student_count FROM batches b ORDER BY b.id DESC`).all();
  res.json({ batches });
});

app.post('/api/batches', (req, res) => {
  const { name, subject, teacher, schedule } = req.body || {};
  if (!name) return res.status(400).json({ error: 'Batch name required' });
  try {
    const info = db.prepare('INSERT INTO batches (name, subject, teacher, schedule) VALUES (?,?,?,?)').run(name, subject || null, teacher || null, schedule || null);
    logActivity('teacher', 'Created batch', name);
    res.json({ id: info.lastInsertRowid });
  } catch (e) { res.status(400).json({ error: 'Batch name already exists' }); }
});

app.put('/api/batches/:id', (req, res) => {
  const { name, subject, teacher, schedule } = req.body;
  db.prepare('UPDATE batches SET name=?, subject=?, teacher=?, schedule=? WHERE id=?').run(name, subject, teacher, schedule, Number(req.params.id));
  res.json({ ok: true });
});

app.delete('/api/batches/:id', (req, res) => {
  const id = Number(req.params.id);
  db.prepare('UPDATE students SET batch_id=NULL WHERE batch_id=?').run(id);
  db.prepare('DELETE FROM batches WHERE id=?').run(id);
  logActivity('teacher', 'Deleted batch', `id=${id}`);
  res.json({ ok: true });
});

app.get('/api/attendance', (req, res) => {
  const date = req.query.date;
  const batchId = req.query.batch_id;
  let rows;
  if (date && batchId) {
    rows = db.prepare(`SELECT a.*, s.name as student_name, s.student_code FROM attendance a JOIN students s ON s.id = a.student_id WHERE a.date=? AND a.batch_id=? ORDER BY s.name`).all(date, Number(batchId));
  } else if (date) {
    rows = db.prepare(`SELECT a.*, s.name as student_name, s.student_code FROM attendance a JOIN students s ON s.id = a.student_id WHERE a.date=? ORDER BY s.name`).all(date);
  } else {
    rows = db.prepare(`SELECT a.*, s.name as student_name, s.student_code FROM attendance a JOIN students s ON s.id = a.student_id ORDER BY a.date DESC LIMIT 100`).all();
  }
  res.json({ attendance: rows });
});

app.post('/api/attendance', (req, res) => {
  const { records } = req.body || {};
  if (!Array.isArray(records) || records.length === 0) return res.status(400).json({ error: 'No records' });
  const upsert = db.prepare(`INSERT INTO attendance (student_id, batch_id, date, status) VALUES (?,?,?,?) ON CONFLICT(student_id, date) DO UPDATE SET status=excluded.status, batch_id=excluded.batch_id`);
  const tx = db.transaction(() => { for (const r of records) upsert.run(r.student_id, r.batch_id || null, r.date, r.status); });
  tx();
  logActivity('teacher', 'Marked attendance', `${records.length} records`);
  res.json({ ok: true });
});

app.get('/api/exams', (req, res) => {
  const exams = db.prepare('SELECT e.*, b.name as batch_name FROM exams e LEFT JOIN batches b ON b.id=e.batch_id ORDER BY e.id DESC').all();
  res.json({ exams });
});

app.post('/api/exams', (req, res) => {
  const { name, batch_id, subject, max_marks, exam_date } = req.body || {};
  if (!name || !max_marks) return res.status(400).json({ error: 'Name and max marks required' });
  const info = db.prepare('INSERT INTO exams (name, batch_id, subject, max_marks, exam_date) VALUES (?,?,?,?,?)').run(name, batch_id || null, subject || null, Number(max_marks), exam_date || null);
  logActivity('teacher', 'Created exam', name);
  res.json({ id: info.lastInsertRowid });
});

app.delete('/api/exams/:id', (req, res) => {
  const id = Number(req.params.id);
  db.prepare('DELETE FROM results WHERE exam_id=?').run(id);
  db.prepare('DELETE FROM exams WHERE id=?').run(id);
  res.json({ ok: true });
});

app.get('/api/exams/:id/results', (req, res) => {
  const id = Number(req.params.id);
  const exam = db.prepare('SELECT * FROM exams WHERE id=?').get(id);
  if (!exam) return res.status(404).json({ error: 'Not found' });
  const results = db.prepare(`SELECT r.*, s.name as student_name, s.student_code FROM results r JOIN students s ON s.id = r.student_id WHERE r.exam_id=? ORDER BY s.name`).all(id);
  res.json({ exam, results });
});

app.post('/api/exams/:id/results', (req, res) => {
  const id = Number(req.params.id);
  const exam = db.prepare('SELECT * FROM exams WHERE id=?').get(id);
  if (!exam) return res.status(404).json({ error: 'Not found' });
  const { results } = req.body || {};
  const upsert = db.prepare(`INSERT INTO results (exam_id, student_id, marks) VALUES (?,?,?) ON CONFLICT(exam_id, student_id) DO UPDATE SET marks=excluded.marks`);
  const tx = db.transaction(() => {
    for (const r of results) {
      if (r.marks < 0 || r.marks > exam.max_marks) throw new Error(`Marks out of range 0-${exam.max_marks}`);
      upsert.run(id, r.student_id, Number(r.marks));
    }
  });
  try { tx(); res.json({ ok: true }); } catch (e) { res.status(400).json({ error: e.message }); }
});

app.get('/api/reports/students', (req, res) => {
  res.json({ rows: db.prepare('SELECT s.*, b.name as batch_name FROM students s LEFT JOIN batches b ON b.id=s.batch_id ORDER BY s.id').all() });
});

app.get('/api/reports/payments', (req, res) => {
  res.json({ rows: db.prepare(`SELECT p.*, s.name as student_name, s.student_code FROM payments p JOIN students s ON s.id = p.student_id ORDER BY p.payment_date DESC`).all() });
});

app.get('/api/reports/pending', (req, res) => {
  res.json({ rows: db.prepare(`SELECT s.id, s.student_code, s.name, s.mobile, b.name as batch_name, (SELECT COALESCE(SUM(amount),0) - COALESCE(SUM(paid_amount),0) FROM fees WHERE student_id=s.id) as pending FROM students s LEFT JOIN batches b ON b.id=s.batch_id WHERE (SELECT COALESCE(SUM(amount),0) - COALESCE(SUM(paid_amount),0) FROM fees WHERE student_id=s.id) > 0 ORDER BY pending DESC`).all() });
});

app.get('*', (req, res) => { res.sendFile(path.join(__dirname, 'public', 'index.html')); });

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => { console.log(`✅ Server running on port ${PORT}`); });
