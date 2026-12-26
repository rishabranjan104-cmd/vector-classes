 const express = require('express');
const { Pool } = require('pg');
const path = require('path');
const crypto = require('crypto');

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false,
  max: 5,
  idleTimeoutMillis: 10000,
  connectionTimeoutMillis: 15000
});

function hashPassword(pw) {
  return crypto.createHash('sha256').update(pw + '::VC_SALT_2024').digest('hex');
}

async function logActivity(actor, action, details = '') {
  try {
    await pool.query('INSERT INTO activities (actor, action, details) VALUES ($1, $2, $3)', [actor, action, details || '']);
  } catch (e) {}
}

async function generateMonthlyFees() {
  const curYear = new Date().getFullYear();
  const curMonth = new Date().getMonth() + 1;
  const res = await pool.query("SELECT id, admission_date FROM students WHERE status='active'");
  for (const s of res.rows) {
    if (!s.admission_date) continue;
    const parts = s.admission_date.split('-');
    const y = Number(parts[0]);
    const m = Number(parts[1]);
    if (!y || !m) continue;
    for (let year = y; year <= curYear; year++) {
      for (let month = 1; month <= 12; month++) {
        if (year === y && month < m) continue;
        if (year > curYear) continue;
        if (year === curYear && month > curMonth + 1) continue;
        const isUpcoming = (year > curYear) || (year === curYear && month > curMonth);
        const status = isUpcoming ? 'upcoming' : 'pending';
        await pool.query(`
          INSERT INTO fees (student_id, year, month, amount, paid_amount, status)
          VALUES ($1, $2, $3, 500, 0, $4)
          ON CONFLICT (student_id, year, month) DO NOTHING
        `, [s.id, year, month, status]);
      }
    }
  }
}

async function recomputeStatuses() {
  const curYear = new Date().getFullYear();
  const curMonth = new Date().getMonth() + 1;
  const res = await pool.query('SELECT * FROM fees');
  for (const f of res.rows) {
    let st;
    if (Number(f.paid_amount) >= Number(f.amount)) st = 'paid';
    else if (Number(f.paid_amount) > 0) st = 'partial';
    else st = (f.year > curYear || (f.year === curYear && f.month > curMonth)) ? 'upcoming' : 'pending';
    if (st !== f.status) {
      await pool.query('UPDATE fees SET status=$1 WHERE id=$2', [st, f.id]);
    }
  }
}

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS teacher (id SERIAL PRIMARY KEY, username TEXT UNIQUE, password_hash TEXT, name TEXT);
    CREATE TABLE IF NOT EXISTS batches (id SERIAL PRIMARY KEY, name TEXT UNIQUE, subject TEXT, teacher TEXT, schedule TEXT);
    CREATE TABLE IF NOT EXISTS students (id SERIAL PRIMARY KEY, student_code TEXT UNIQUE, name TEXT, parent_name TEXT, mobile TEXT, class_name TEXT, batch_id INTEGER REFERENCES batches(id) ON DELETE SET NULL, admission_date TEXT, monthly_fee INTEGER DEFAULT 500, status TEXT DEFAULT 'active', address TEXT);
    CREATE TABLE IF NOT EXISTS fees (id SERIAL PRIMARY KEY, student_id INTEGER REFERENCES students(id) ON DELETE CASCADE, year INTEGER, month INTEGER, amount INTEGER DEFAULT 500, paid_amount INTEGER DEFAULT 0, status TEXT DEFAULT 'pending', UNIQUE(student_id, year, month));
    CREATE TABLE IF NOT EXISTS payments (id SERIAL PRIMARY KEY, student_id INTEGER REFERENCES students(id) ON DELETE CASCADE, amount INTEGER, method TEXT, payment_date TEXT, note TEXT, receipt_no TEXT UNIQUE);
    CREATE TABLE IF NOT EXISTS attendance (id SERIAL PRIMARY KEY, student_id INTEGER REFERENCES students(id) ON DELETE CASCADE, batch_id INTEGER REFERENCES batches(id) ON DELETE SET NULL, date TEXT, status TEXT, UNIQUE(student_id, date));
    CREATE TABLE IF NOT EXISTS exams (id SERIAL PRIMARY KEY, name TEXT, batch_id INTEGER REFERENCES batches(id) ON DELETE SET NULL, subject TEXT, max_marks INTEGER DEFAULT 100, exam_date TEXT);
    CREATE TABLE IF NOT EXISTS results (id SERIAL PRIMARY KEY, exam_id INTEGER REFERENCES exams(id) ON DELETE CASCADE, student_id INTEGER REFERENCES students(id) ON DELETE CASCADE, marks INTEGER, UNIQUE(exam_id, student_id));
    CREATE TABLE IF NOT EXISTS activities (id SERIAL PRIMARY KEY, actor TEXT, action TEXT, details TEXT, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);
  `);

  const hash = hashPassword('Mukesh@2024');
  await pool.query(`
    INSERT INTO teacher (username, password_hash, name)
    VALUES ($1, $2, $3)
    ON CONFLICT (username) DO UPDATE SET password_hash = EXCLUDED.password_hash, name = EXCLUDED.name
  `, ['mukeshyadav', hash, 'Mukesh Yadav']);

  await generateMonthlyFees();
  await recomputeStatuses();
}

app.post('/api/login', async (req, res) => {
  try {
    const { username, password } = req.body || {};
    const hash = hashPassword(password || '');
    const r = await pool.query('SELECT * FROM teacher WHERE LOWER(username) = LOWER($1) AND password_hash = $2', [(username || '').trim(), hash]);
    if (r.rows.length === 0) return res.status(401).json({ error: 'Invalid username or password' });
    const teacher = r.rows[0];
    res.json({ success: true, teacher: { name: teacher.name, username: teacher.username } });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/dashboard', async (req, res) => {
  try {
    const totalStudents = (await pool.query('SELECT COUNT(*)::int as c FROM students')).rows[0].c;
    const activeStudents = (await pool.query("SELECT COUNT(*)::int as c FROM students WHERE status='active'")).rows[0].c;
    const todayStr = new Date().toISOString().slice(0, 10);
    const todayAttendance = (await pool.query("SELECT COUNT(*)::int as c FROM attendance WHERE date=$1 AND status='present'", [todayStr])).rows[0].c;
    const totalCollected = (await pool.query('SELECT COALESCE(SUM(amount),0)::int as s FROM payments')).rows[0].s;
    const totalPending = (await pool.query('SELECT COALESCE(SUM(amount - paid_amount),0)::int as s FROM fees')).rows[0].s;
    const recentAdmissions = (await pool.query('SELECT id, student_code, name, admission_date, class_name FROM students ORDER BY admission_date DESC, id DESC LIMIT 5')).rows;
    const recentActivities = (await pool.query('SELECT actor, action, details, created_at FROM activities ORDER BY id DESC LIMIT 8')).rows;
    res.json({ stats: { totalStudents, activeStudents, todayAttendance, totalCollected, totalPending }, recentAdmissions, recentActivities });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/students', async (req, res) => {
  try {
    const search = (req.query.search || '').toString().trim().toLowerCase();
    let r;
    if (search) {
      const like = `%${search}%`;
      r = await pool.query(`
        SELECT s.*, b.name as batch_name,
          (SELECT COALESCE(SUM(amount),0) - COALESCE(SUM(paid_amount),0) FROM fees WHERE student_id = s.id)::int as pending
        FROM students s LEFT JOIN batches b ON b.id = s.batch_id
        WHERE LOWER(s.name) LIKE $1 OR LOWER(s.student_code) LIKE $1 OR s.mobile LIKE $1
        ORDER BY s.id DESC
      `, [like]);
    } else {
      r = await pool.query(`
        SELECT s.*, b.name as batch_name,
          (SELECT COALESCE(SUM(amount),0) - COALESCE(SUM(paid_amount),0) FROM fees WHERE student_id = s.id)::int as pending
        FROM students s LEFT JOIN batches b ON b.id = s.batch_id
        ORDER BY s.id DESC
      `);
    }
    res.json({ students: r.rows });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/students', async (req, res) => {
  try {
    const { name, parent_name, mobile, class_name, batch_id, admission_date, address } = req.body || {};
    if (!name || !mobile || !admission_date) return res.status(400).json({ error: 'Name, mobile and admission date are required.' });
    const year = admission_date.slice(0, 4);
    const last = await pool.query('SELECT student_code FROM students WHERE student_code LIKE $1 ORDER BY student_code DESC LIMIT 1', [`VC-${year}-%`]);
    let seq = 1;
    if (last.rows.length > 0) {
      const parts = last.rows[0].student_code.split('-');
      seq = parseInt(parts[2], 10) + 1;
    }
    const student_code = `VC-${year}-${String(seq).padStart(4, '0')}`;
    const info = await pool.query(`
      INSERT INTO students (student_code, name, parent_name, mobile, class_name, batch_id, admission_date, address)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING id, student_code
    `, [student_code, name.trim(), parent_name || null, mobile.trim(), class_name || null, batch_id ? Number(batch_id) : null, admission_date, address || null]);
    await generateMonthlyFees();
    await recomputeStatuses();
    await logActivity('teacher', 'Added student', `${name} (${student_code})`);
    res.json({ id: info.rows[0].id, student_code: info.rows[0].student_code });
  } catch (e) {
    console.error(e);
    res.status(400).json({ error: 'Could not add student: ' + e.message });
  }
});

app.put('/api/students/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const { name, parent_name, mobile, class_name, batch_id, admission_date, status, address } = req.body || {};
    await pool.query(`
      UPDATE students SET name=$1, parent_name=$2, mobile=$3, class_name=$4, batch_id=$5, admission_date=$6, status=$7, address=$8
      WHERE id=$9
    `, [name, parent_name || null, mobile, class_name || null, batch_id ? Number(batch_id) : null, admission_date, status || 'active', address || null, id]);
    await generateMonthlyFees();
    await recomputeStatuses();
    await logActivity('teacher', 'Edited student', `${name}`);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Could not update student' });
  }
});

app.delete('/api/students/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const s = await pool.query('SELECT name FROM students WHERE id=$1', [id]);
    await pool.query('DELETE FROM students WHERE id=$1', [id]);
    await logActivity('teacher', 'Deleted student', s.rows[0] ? s.rows[0].name : `id=${id}`);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Could not delete student' });
  }
});

app.post('/api/fee-check', async (req, res) => {
  try {
    const { studentCode, mobile } = req.body || {};
    if (!studentCode || !mobile) return res.status(400).json({ error: 'Student ID and mobile are required.' });
    const r = await pool.query('SELECT * FROM students WHERE UPPER(student_code)=UPPER($1) AND mobile=$2', [studentCode.trim(), mobile.trim()]);
    if (r.rows.length === 0) return res.status(404).json({ error: 'Student record not found. Please check your details.' });
    const student = r.rows[0];
    const fees = (await pool.query('SELECT * FROM fees WHERE student_id=$1 ORDER BY year, month', [student.id])).rows;
    const payments = (await pool.query('SELECT * FROM payments WHERE student_id=$1 ORDER BY payment_date DESC', [student.id])).rows;
    const batch = student.batch_id ? (await pool.query('SELECT name FROM batches WHERE id=$1', [student.batch_id])).rows[0] : null;
    const total = fees.reduce((s, f) => s + Number(f.amount), 0);
    const paid = fees.reduce((s, f) => s + Number(f.paid_amount), 0);
    res.json({
      student: { name: student.name, studentCode: student.student_code, className: student.class_name, batch: batch ? batch.name : null, admissionDate: student.admission_date },
      fees, payments, summary: { total, paid, pending: total - paid }
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/pay-clear/:studentId', async (req, res) => {
  const studentId = Number(req.params.studentId);
  const { amount, method, note } = req.body || {};
  const amt = Number(amount);
  if (!amt || amt <= 0) return res.status(400).json({ error: 'Invalid amount' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const unpaidRes = await client.query("SELECT * FROM fees WHERE student_id=$1 AND status IN ('pending','partial') ORDER BY year, month", [studentId]);
    const unpaid = unpaidRes.rows;
    const totalDue = unpaid.reduce((s, f) => s + (Number(f.amount) - Number(f.paid_amount)), 0);
    if (amt > totalDue) { await client.query('ROLLBACK'); return res.status(400).json({ error: `Amount exceeds outstanding (₹${totalDue}).` }); }
    let remaining = amt;
    const receiptNo = 'RCP-' + Date.now();
    for (const f of unpaid) {
      if (remaining <= 0) break;
      const due = Number(f.amount) - Number(f.paid_amount);
      const take = Math.min(due, remaining);
      await client.query('UPDATE fees SET paid_amount = paid_amount + $1 WHERE id=$2', [take, f.id]);
      remaining -= take;
    }
    await client.query(`INSERT INTO payments (student_id, amount, method, payment_date, note, receipt_no) VALUES ($1, $2, $3, $4, $5, $6)`, [studentId, amt, method || 'cash', new Date().toISOString().slice(0, 10), note || null, receiptNo]);
    await client.query('COMMIT');
    await recomputeStatuses();
    const s = (await pool.query('SELECT name FROM students WHERE id=$1', [studentId])).rows[0];
    await logActivity('teacher', 'PAY CLEAR', `${s ? s.name : ''} paid ₹${amt} (${receiptNo})`);
    res.json({ ok: true, receipt_no: receiptNo });
  } catch (e) {
    await client.query('ROLLBACK');
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  } finally {
    client.release();
  }
});

app.get('/api/batches', async (req, res) => {
  try {
    const r = await pool.query(`SELECT b.*, (SELECT COUNT(*)::int FROM students WHERE batch_id = b.id) as student_count FROM batches b ORDER BY b.id DESC`);
    res.json({ batches: r.rows });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

app.post('/api/batches', async (req, res) => {
  try {
    const { name, subject, teacher, schedule } = req.body || {};
    if (!name) return res.status(400).json({ error: 'Batch name required' });
    const r = await pool.query('INSERT INTO batches (name, subject, teacher, schedule) VALUES ($1, $2, $3, $4) RETURNING id', [name.trim(), subject || null, teacher || null, schedule || null]);
    await logActivity('teacher', 'Created batch', name);
    res.json({ id: r.rows[0].id });
  } catch (e) { res.status(400).json({ error: 'Batch name already exists' }); }
});

app.put('/api/batches/:id', async (req, res) => {
  try {
    const { name, subject, teacher, schedule } = req.body || {};
    await pool.query('UPDATE batches SET name=$1, subject=$2, teacher=$3, schedule=$4 WHERE id=$5', [name, subject || null, teacher || null, schedule || null, Number(req.params.id)]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

app.delete('/api/batches/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    await pool.query('DELETE FROM batches WHERE id=$1', [id]);
    await logActivity('teacher', 'Deleted batch', `id=${id}`);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

app.get('/api/attendance', async (req, res) => {
  try {
    const date = req.query.date;
    const batchId = req.query.batch_id;
    let r;
    if (date && batchId) {
      r = await pool.query(`SELECT a.*, s.name as student_name, s.student_code FROM attendance a JOIN students s ON s.id = a.student_id WHERE a.date=$1 AND a.batch_id=$2 ORDER BY s.name`, [date, Number(batchId)]);
    } else if (date) {
      r = await pool.query(`SELECT a.*, s.name as student_name, s.student_code FROM attendance a JOIN students s ON s.id = a.student_id WHERE a.date=$1 ORDER BY s.name`, [date]);
    } else {
      r = await pool.query(`SELECT a.*, s.name as student_name, s.student_code FROM attendance a JOIN students s ON s.id = a.student_id ORDER BY a.date DESC LIMIT 100`);
    }
    res.json({ attendance: r.rows });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

app.post('/api/attendance', async (req, res) => {
  try {
    const { records } = req.body || {};
    if (!Array.isArray(records) || records.length === 0) return res.status(400).json({ error: 'No records' });
    for (const r of records) {
      await pool.query(`
        INSERT INTO attendance (student_id, batch_id, date, status) VALUES ($1, $2, $3, $4)
        ON CONFLICT (student_id, date) DO UPDATE SET status = EXCLUDED.status, batch_id = EXCLUDED.batch_id
      `, [r.student_id, r.batch_id || null, r.date, r.status]);
    }
    await logActivity('teacher', 'Marked attendance', `${records.length} records`);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

app.get('/api/exams', async (req, res) => {
  try {
    const r = await pool.query('SELECT e.*, b.name as batch_name FROM exams e LEFT JOIN batches b ON b.id=e.batch_id ORDER BY e.id DESC');
    res.json({ exams: r.rows });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

app.post('/api/exams', async (req, res) => {
  try {
    const { name, batch_id, subject, max_marks, exam_date } = req.body || {};
    if (!name || !max_marks) return res.status(400).json({ error: 'Name and max marks required' });
    const r = await pool.query('INSERT INTO exams (name, batch_id, subject, max_marks, exam_date) VALUES ($1, $2, $3, $4, $5) RETURNING id', [name, batch_id ? Number(batch_id) : null, subject || null, Number(max_marks), exam_date || null]);
    await logActivity('teacher', 'Created exam', name);
    res.json({ id: r.rows[0].id });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

app.delete('/api/exams/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM exams WHERE id=$1', [Number(req.params.id)]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

app.get('/api/exams/:id/results', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const exam = (await pool.query('SELECT * FROM exams WHERE id=$1', [id])).rows[0];
    if (!exam) return res.status(404).json({ error: 'Not found' });
    const results = (await pool.query(`SELECT r.*, s.name as student_name, s.student_code FROM results r JOIN students s ON s.id = r.student_id WHERE r.exam_id=$1 ORDER BY s.name`, [id])).rows;
    res.json({ exam, results });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

app.post('/api/exams/:id/results', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const exam = (await pool.query('SELECT * FROM exams WHERE id=$1', [id])).rows[0];
    if (!exam) return res.status(404).json({ error: 'Not found' });
    const { results } = req.body || {};
    for (const r of results) {
      if (r.marks < 0 || r.marks > exam.max_marks) return res.status(400).json({ error: `Marks out of range 0-${exam.max_marks}` });
      await pool.query(`INSERT INTO results (exam_id, student_id, marks) VALUES ($1, $2, $3) ON CONFLICT (exam_id, student_id) DO UPDATE SET marks = EXCLUDED.marks`, [id, r.student_id, Number(r.marks)]);
    }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

app.get('/api/reports/students', async (req, res) => {
  try {
    const r = await pool.query('SELECT s.*, b.name as batch_name FROM students s LEFT JOIN batches b ON b.id=s.batch_id ORDER BY s.id');
    res.json({ rows: r.rows });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

app.get('/api/reports/payments', async (req, res) => {
  try {
    const r = await pool.query(`SELECT p.*, s.name as student_name, s.student_code FROM payments p JOIN students s ON s.id = p.student_id ORDER BY p.payment_date DESC`);
    res.json({ rows: r.rows });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

app.get('/api/reports/pending', async (req, res) => {
  try {
    const r = await pool.query(`
      SELECT s.id, s.student_code, s.name, s.mobile, b.name as batch_name,
        (SELECT COALESCE(SUM(amount),0) - COALESCE(SUM(paid_amount),0) FROM fees WHERE student_id=s.id)::int as pending
      FROM students s LEFT JOIN batches b ON b.id=s.batch_id
      WHERE (SELECT COALESCE(SUM(amount),0) - COALESCE(SUM(paid_amount),0) FROM fees WHERE student_id=s.id) > 0
      ORDER BY pending DESC
    `);
    res.json({ rows: r.rows });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

app.get('*', (req, res) => { res.sendFile(path.join(__dirname, 'public', 'index.html')); });

const PORT = process.env.PORT || 3000;
initDb().then(() => {
  app.listen(PORT, '0.0.0.0', () => { console.log(`✅ Server running on port ${PORT}`); });
}).catch(err => {
  console.error('❌ DB init failed:', err);
  app.listen(PORT, '0.0.0.0', () => { console.log(`⚠️ Server started on port ${PORT} (DB error)`); });
});
