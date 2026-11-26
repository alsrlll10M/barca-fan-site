const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const mysql = require('mysql2/promise');

const app = express();
const db = mysql.createPool({
  host: 'localhost',
  user: 'barca',
  password: 'Barca1234!',
  database: 'barca',
  charset: 'utf8mb4'
});

const BOARDS = { notice: '공지사항', free: '자유게시판', review: '경기 후기' };
const FLAGS = {
  '브라질': 'br', '스페인': 'es', '카메룬': 'cm', '아르헨티나': 'ar',
  '포르투갈': 'pt', '멕시코': 'mx', '우루과이': 'uy', '크로아티아': 'hr'
};
const PER_PAGE = 10;

app.set('view engine', 'ejs');
app.use(express.urlencoded({ extended: false }));
app.use(session({ secret: 'barca-secret-key', resave: false, saveUninitialized: false }));
app.use((req, res, next) => {
  res.locals.user = req.session.user || null;
  res.locals.boards = BOARDS;
  res.locals.flagOf = (nation) => FLAGS[nation] || null;
  res.locals.fmt = (d) => new Date(d).toLocaleDateString('ko-KR', { timeZone: 'Asia/Seoul' });
  next();
});

function needLogin(req, res, next) {
  if (!req.session.user) return res.redirect('/login');
  next();
}
function needAdmin(req, res, next) {
  if (!req.session.user || req.session.user.role !== 'admin') {
    return res.status(403).send('관리자만 사용할 수 있습니다.');
  }
  next();
}

// 홈
app.get('/', async (req, res) => {
  const [notices] = await db.query("SELECT id, title, created_at FROM posts WHERE board = 'notice' ORDER BY id DESC LIMIT 5");
  const [latest] = await db.query("SELECT id, title, board, created_at FROM posts WHERE board <> 'notice' ORDER BY id DESC LIMIT 5");
  const [players] = await db.query('SELECT id, name, shirt_number, nationality FROM players ORDER BY id');
  const [matches] = await db.query(
    "SELECT DATE_FORMAT(match_date, '%c월 %e일') AS d, ELT(DAYOFWEEK(match_date), '일','월','화','수','목','금','토') AS wd, DATE_FORMAT(match_date, '%H:%i') AS t, competition, opponent, home_away, venue, DATEDIFF(match_date, DATE_ADD(UTC_TIMESTAMP(), INTERVAL 9 HOUR)) AS dday FROM matches WHERE match_date >= DATE_ADD(UTC_TIMESTAMP(), INTERVAL 9 HOUR) AND match_date < '2027-01-01' ORDER BY match_date"
  );
  let favIds = [];
  if (req.session.user) {
    const [rows] = await db.query('SELECT player_id FROM favorites WHERE user_id = ?', [req.session.user.id]);
    favIds = rows.map(r => r.player_id);
  }
  res.render('index', { notices, latest, players, matches, favIds });
});

// 선수 상세
app.get('/player/:id', async (req, res) => {
  const [rows] = await db.query('SELECT * FROM players WHERE id = ?', [req.params.id]);
  if (rows.length === 0) return res.status(404).send('선수를 찾을 수 없습니다.');
  let isFav = false;
  if (req.session.user) {
    const [f] = await db.query('SELECT 1 FROM favorites WHERE user_id = ? AND player_id = ?', [req.session.user.id, req.params.id]);
    isFav = f.length > 0;
  }
  res.render('player', { p: rows[0], isFav });
});

// 관리자: 선수 사진 주소 등록
app.post('/admin/player/:id/image', needAdmin, async (req, res) => {
  const url = (req.body.image_url || '').trim() || null;
  await db.query('UPDATE players SET image_url = ? WHERE id = ?', [url, req.params.id]);
  res.redirect('/player/' + req.params.id);
});

// 즐겨찾기
app.post('/favorite/:id', needLogin, async (req, res) => {
  await db.query('INSERT IGNORE INTO favorites (user_id, player_id) VALUES (?, ?)', [req.session.user.id, req.params.id]);
  res.redirect('/player/' + req.params.id);
});
app.post('/unfavorite/:id', needLogin, async (req, res) => {
  await db.query('DELETE FROM favorites WHERE user_id = ? AND player_id = ?', [req.session.user.id, req.params.id]);
  res.redirect(req.get('Referer') || '/favorites');
});
app.get('/favorites', needLogin, async (req, res) => {
  const [players] = await db.query(
    'SELECT p.id, p.name, p.shirt_number, p.nationality FROM players p JOIN favorites f ON p.id = f.player_id WHERE f.user_id = ? ORDER BY f.created_at',
    [req.session.user.id]
  );
  res.render('favorites', { players });
});

// 게시판 목록
app.get('/board/:board', async (req, res) => {
  const name = BOARDS[req.params.board];
  if (!name) return res.status(404).send('없는 게시판입니다.');
  const page = Math.max(parseInt(req.query.page) || 1, 1);
  const [[{ total }]] = await db.query('SELECT COUNT(*) AS total FROM posts WHERE board = ?', [req.params.board]);
  const [posts] = await db.query(
    'SELECT p.id, p.title, p.views, p.created_at, u.username, (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id) AS cnt FROM posts p JOIN users u ON p.user_id = u.id WHERE p.board = ? ORDER BY p.id DESC LIMIT ? OFFSET ?',
    [req.params.board, PER_PAGE, (page - 1) * PER_PAGE]
  );
  const totalPages = Math.max(Math.ceil(total / PER_PAGE), 1);
  res.render('board', { boardKey: req.params.board, boardName: name, posts, page, totalPages, total });
});

// 글쓰기
function canWrite(req, board) {
  if (board === 'notice') return req.session.user.role === 'admin';
  return true;
}
app.get('/board/:board/write', needLogin, (req, res) => {
  const name = BOARDS[req.params.board];
  if (!name) return res.status(404).send('없는 게시판입니다.');
  if (!canWrite(req, req.params.board)) return res.status(403).send('공지사항은 관리자만 쓸 수 있습니다.');
  res.render('write', { boardKey: req.params.board, boardName: name, error: null });
});
app.post('/board/:board/write', needLogin, async (req, res) => {
  const name = BOARDS[req.params.board];
  if (!name) return res.status(404).send('없는 게시판입니다.');
  if (!canWrite(req, req.params.board)) return res.status(403).send('공지사항은 관리자만 쓸 수 있습니다.');
  const title = (req.body.title || '').trim();
  const content = (req.body.content || '').trim();
  if (!title || !content) {
    return res.render('write', { boardKey: req.params.board, boardName: name, error: '제목과 내용을 모두 입력하세요.' });
  }
  const [r] = await db.query('INSERT INTO posts (board, user_id, title, content) VALUES (?, ?, ?, ?)',
    [req.params.board, req.session.user.id, title, content]);
  res.redirect('/post/' + r.insertId);
});

// 게시글 보기
app.get('/post/:id', async (req, res) => {
  const [rows] = await db.query('SELECT p.*, u.username FROM posts p JOIN users u ON p.user_id = u.id WHERE p.id = ?', [req.params.id]);
  if (rows.length === 0) return res.status(404).send('게시글이 없습니다.');
  await db.query('UPDATE posts SET views = views + 1 WHERE id = ?', [req.params.id]);
  const [comments] = await db.query('SELECT c.*, u.username FROM comments c JOIN users u ON c.user_id = u.id WHERE c.post_id = ? ORDER BY c.id', [req.params.id]);
  const post = rows[0];
  post.views += 1;
  res.render('post', { post, comments, boardName: BOARDS[post.board] || '' });
});

// 댓글 쓰기
app.post('/post/:id/comment', needLogin, async (req, res) => {
  const content = (req.body.content || '').trim();
  if (content) {
    await db.query('INSERT INTO comments (post_id, user_id, content) VALUES (?, ?, ?)', [req.params.id, req.session.user.id, content]);
  }
  res.redirect('/post/' + req.params.id);
});

// 게시글 삭제 (작성자 또는 관리자)
app.post('/post/:id/delete', needLogin, async (req, res) => {
  const [rows] = await db.query('SELECT * FROM posts WHERE id = ?', [req.params.id]);
  if (rows.length === 0) return res.redirect('/');
  const post = rows[0];
  if (post.user_id !== req.session.user.id && req.session.user.role !== 'admin') {
    return res.status(403).send('삭제 권한이 없습니다.');
  }
  await db.query('DELETE FROM comments WHERE post_id = ?', [post.id]);
  await db.query('DELETE FROM posts WHERE id = ?', [post.id]);
  res.redirect('/board/' + post.board);
});

// 회원가입
app.get('/register', (req, res) => res.render('register', { error: null }));
app.post('/register', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) {
    return res.render('register', { error: '아이디와 비밀번호를 입력하세요.' });
  }
  const [exist] = await db.query('SELECT id FROM users WHERE username = ?', [username]);
  if (exist.length > 0) {
    return res.render('register', { error: '이미 사용 중인 아이디입니다.' });
  }
  const hash = await bcrypt.hash(password, 10);
  await db.query('INSERT INTO users (username, password) VALUES (?, ?)', [username, hash]);
  res.redirect('/login');
});

// 로그인 / 로그아웃
app.get('/login', (req, res) => res.render('login', { error: null }));
app.post('/login', async (req, res) => {
  const { username, password } = req.body;
  const [rows] = await db.query('SELECT * FROM users WHERE username = ?', [username]);
  if (rows.length === 0 || !(await bcrypt.compare(password, rows[0].password))) {
    return res.render('login', { error: '아이디 또는 비밀번호가 틀렸습니다.' });
  }
  req.session.user = { id: rows[0].id, username: rows[0].username, role: rows[0].role };
  res.redirect('/');
});
app.get('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/'));
});

app.listen(3000, () => console.log('서버 실행 중: 포트 3000'));
