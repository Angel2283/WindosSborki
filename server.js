// ------------------
// Полный server.js с фронтендом и авто-подбором порта
// ------------------

const express = require('express');
const multer = require('multer');
const fs = require('fs');
const sqlite3 = require('sqlite3').verbose();
const TelegramBot = require('node-telegram-bot-api');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const net = require('net');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

// --- Telegram ---
const BOT_TOKEN = '8468449373:AAEkGrIULxcn0-OFPioWw8jTCHbiIcXKZO0';
const CHAT_ID = '8468449373';
const bot = new TelegramBot(BOT_TOKEN, { polling: true });

// --- Multer ---
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, 'uploads/'),
  filename: (req, file, cb) => cb(null, Date.now() + '-' + file.originalname)
});
const upload = multer({ storage });

// --- SQLite ---
const db = new sqlite3.Database('./database.db');
db.serialize(() => {
  db.run(`CREATE TABLE IF NOT EXISTS builds (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    version TEXT,
    arch TEXT,
    description TEXT,
    link TEXT
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS upload_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    version TEXT,
    arch TEXT,
    status TEXT,
    timestamp TEXT,
    link TEXT
  )`);
});

// --- Очередь загрузок ---
let uploadQueue = [];
let processing = false;

// --- Логирование ---
function logStatus(data){
  const now = new Date().toISOString();
  db.run(`INSERT INTO upload_log (name, version, arch, status, timestamp, link) VALUES (?,?,?,?,?,?)`,
    [data.name, data.version, data.arch, data.status, now, data.link || null]);
}

// --- Очередь обработки ---
async function processQueue(){
  if(processing || uploadQueue.length===0) return;
  processing = true;
  const task = uploadQueue.shift();
  const { filePath, data, socketId, statusId } = task;

  if(task.cancelled){
    if(fs.existsSync(filePath)) fs.unlinkSync(filePath);
    io.to(socketId).emit('status_update', { id: statusId, status: 'Отменено', progress: 0, color: 'gray', name: data.name });
    logStatus({ name: data.name, version: data.version, arch: data.arch, status: 'Отменено', link: null });
    processing = false;
    processQueue();
    return;
  }

  try{
    io.to(socketId).emit('status_update', { id: statusId, status: 'Загружается...', progress: 0, color: 'blue', name: data.name });
    logStatus({ name: data.name, version: data.version, arch: data.arch, status: 'Загружается', link: null });

    const stream = fs.createReadStream(filePath);
    const totalSize = fs.statSync(filePath).size;
    let uploaded = 0;

    stream.on('data', chunk=>{
      uploaded += chunk.length;
      const percent = Math.round((uploaded/totalSize)*100);
      io.to(socketId).emit('status_update', { id: statusId, status: 'Загружается...', progress: percent, color: 'blue', name: data.name });
    });

    stream.on('end', async ()=>{
      await bot.sendDocument(CHAT_ID, filePath, {}, { filename: path.basename(filePath) });
      const listener = (msg)=>{
        if(msg.chat.id==CHAT_ID && msg.text && msg.text.includes('terabox.com')){
          const teraboxLink = msg.text;
          db.run('INSERT INTO builds (name, version, arch, description, link) VALUES (?,?,?,?,?)',
            [data.name, data.version, data.arch, data.description, teraboxLink], ()=>{ 
              io.emit('new_build', { ...data, link: teraboxLink });
            });
          if(fs.existsSync(filePath)) fs.unlinkSync(filePath);
          io.to(socketId).emit('status_update', { id: statusId, status: 'Готово', progress: 100, color: 'green', name: data.name });
          logStatus({ name: data.name, version: data.version, arch: data.arch, status: 'Готово', link: teraboxLink });
          bot.removeListener('message', listener);
          processing = false;
          processQueue();
        }
      };
      bot.on('message', listener);
    });
  } catch(err){
    console.error(err);
    if(fs.existsSync(filePath)) fs.unlinkSync(filePath);
    io.to(socketId).emit('status_update', { id: statusId, status: 'Ошибка', progress: 100, color: 'red', name: data.name });
    logStatus({ name: data.name, version: data.version, arch: data.arch, status: 'Ошибка', link: null });
    processing = false;
    processQueue();
  }
}

// --- Встроенный фронтенд ---
app.get('/', (req,res)=>{
  res.send(`
<html>
<head>
<style>
body { font-family: Arial; margin:20px; background:#121212; color:#e0e0e0; }
input, button { padding:5px; margin:3px; border-radius:3px; border:1px solid #444; background:#1e1e1e; color:#e0e0e0;}
form button { background:#4CAF50; color:white; cursor:pointer; }
form button:hover { background:#45a049; }
.progress-container { width:100%; background:#333; margin:5px 0; border-radius:5px; position:relative; }
.progress-bar { height:25px; width:0%; text-align:center; color:white; line-height:25px; font-weight:bold; background: linear-gradient(90deg,#4CAF50,#81C784); transition:0.3s; }
.cancel-btn { position:absolute; right:5px; top:0; background:#f44336; border:none; color:white; padding:0 7px; cursor:pointer; border-radius:3px; height:25px;}
.cancel-btn:hover { background:#d32f2f; }
#uploadLog, #builds { max-height:300px; overflow-y:auto; border:1px solid #444; padding:5px; border-radius:5px; margin-top:5px; background:#1e1e1e;}
.card { background:#1e1e1e; padding:5px; margin:3px 0; border-radius:4px; border:1px solid #444; }
a { color:#81C784; text-decoration:none; }
a:hover { text-decoration:underline; }
#notification-container { position:fixed; top:20px; right:20px; z-index:1000; }
</style>
</head>
<body>
<h1>Windows Builds (Тёмная тема)</h1>
<form id="uploadForm" enctype="multipart/form-data">
<input name="name" placeholder="Название" required>
<input name="version" placeholder="Версия" required>
<input name="arch" placeholder="x86/x64" required>
<input name="description" placeholder="Описание" required>
<input type="file" name="file" required>
<button>Загрузить в Terabox</button>
</form>
<h2>Статус загрузки</h2>
<div id="uploadStatus"></div>
<h2>История загрузок</h2>
<input id="searchInput" placeholder="Поиск по имени, версии, архитектуре, статусу">
<button id="downloadCSV">Скачать CSV</button>
<div id="uploadLog"></div>
<h2>Доступные сборки</h2>
<div id="builds"></div>
<div id="notification-container"></div>
<script src="/socket.io/socket.io.js"></script>
<script>
const socket = io();
const buildsDiv = document.getElementById('builds');
const statusDiv = document.getElementById('uploadStatus');
const logDiv = document.getElementById('uploadLog');
let statusCounter = 0;

function showNotification(message,type='success'){
  const container = document.getElementById('notification-container');
  const div = document.createElement('div');
  div.innerText = message;
  div.style.background = type==='success'?'#4CAF50':'#f44336';
  div.style.color = 'white'; div.style.padding='10px 15px'; div.style.marginTop='5px'; div.style.borderRadius='5px'; div.style.opacity='0'; div.style.transition='opacity 0.5s';
  container.appendChild(div);
  setTimeout(()=> div.style.opacity='1',50);
  setTimeout(()=>{ div.style.opacity='0'; setTimeout(()=>container.removeChild(div),500); },3000);
}

async function loadBuilds(){
  const res = await fetch('/api/builds'); const builds = await res.json();
  buildsDiv.innerHTML = builds.map(b=>'<div class="card">'+b.name+' ('+b.version+') <a href="'+b.link+'" target="_blank">Скачать</a></div>').join('');
}
loadBuilds();

async function loadLog(filterText=''){
  const res = await fetch('/api/logs'); const logs = await res.json();
  const filtered = logs.filter(l=> (\`\${l.name} \${l.version} \${l.arch} \${l.status}\`).toLowerCase().includes(filterText.toLowerCase()));
  logDiv.innerHTML = filtered.map(l=>'<div class="card">['+l.timestamp+'] '+l.name+' ('+l.version+') ['+l.arch+'] - '+l.status+(l.link? ' <a href="'+l.link+'" target="_blank">Скачать</a>':'')+'</div>').join('');
}
loadLog();

document.getElementById('searchInput').addEventListener('input', e=>loadLog(e.target.value));

document.getElementById('downloadCSV').addEventListener('click', async ()=>{
  const res = await fetch('/api/logs'); const logs = await res.json();
  let csv = 'Название,Версия,Архитектура,Статус,Время,Ссылка\\n';
  logs.forEach(l=>csv+=\`"\${l.name}","\${l.version}","\${l.arch}","\${l.status}","\${l.timestamp}","\${l.link||''}"\\n\`);
  const blob = new Blob([csv], {type:'text/csv'}); const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href=url; a.download='upload_log.csv'; a.click(); URL.revokeObjectURL(url);
});

socket.on('new_build', ()=>{ loadBuilds(); loadLog(document.getElementById('searchInput').value); });

socket.on('status_update', (data)=>{
  loadLog(document.getElementById('searchInput').value);
  if(data.status==='Готово') showNotification('Файл "'+data.name+'" успешно загружен!');
  else if(data.status==='Ошибка') showNotification('Ошибка загрузки файла "'+data.name+'"','error');
});

document.getElementById('uploadForm').addEventListener('submit', e=>{
  e.preventDefault();
  const formData = new FormData(e.target);
  const statusId = statusCounter++;
  const div = document.createElement('div');
  div.id = 'status-'+statusId;
  div.className = 'progress-container';
  div.innerHTML = '<div class="progress-bar" style="width:0%">0%</div><button class="cancel-btn">Отмена</button>';
  statusDiv.appendChild(div);

  div.querySelector('.cancel-btn').addEventListener('click', async ()=>{
    if(confirm('Вы точно хотите отменить эту загрузку?')){
      await fetch('/cancel_upload',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({statusId})});
      alert('Загрузка отменена и файл удалён');
    }
  });

  formData.append('socketId', socket.id);
  formData.append('statusId', statusId);
  const xhr = new XMLHttpRequest(); xhr.open('POST','/upload'); xhr.send(formData);
  e.target.reset();
});
</script>
</body>
</html>
  `);
});

// --- API ---
app.get('/api/builds',(req,res)=>{ db.all('SELECT * FROM builds',[],(err,rows)=>res.json(rows)); });
app.get('/api/logs',(req,res)=>{ db.all('SELECT * FROM upload_log ORDER BY id DESC',[],(err,rows)=>res.json(rows)); });
app.use(express.json());
app.post('/upload', upload.single('file'), (req,res)=>{
  const { name, version, arch, description, socketId, statusId } = req.body;
  const filePath = req.file.path;
  uploadQueue.push({filePath,data:{name,version,arch,description},socketId,statusId,cancelled:false});
  processQueue();
  res.send('Файл добавлен в очередь');
});
app.post('/cancel_upload', (req,res)=>{
  const { statusId } = req.body;
  let found=false;
  uploadQueue = uploadQueue.map(task=>{
    if(task.statusId==statusId && !task.cancelled){ task.cancelled=true; found=true; }
    return task;
  });
  res.send(found?'Загрузка отменена':'Задача не найдена');
});

// --- Авто-подбор свободного порта ---
function findFreePort(startPort, callback){
  const serverTest = net.createServer();
  serverTest.once('error', ()=> findFreePort(startPort+1, callback));
  serverTest.once('listening', ()=> serverTest.close(()=> callback(startPort)));
  serverTest.listen(startPort);
}

findFreePort(3000, (freePort)=>{
  server.listen(freePort, '0.0.0.0', ()=> console.log('Server running: http://localhost:' + freePort));
});
