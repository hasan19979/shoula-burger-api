const { Server } = require('socket.io');
const sessions = require('./sessions');

let io = null;

/** بتتصل مرة وحدة من server.js وقت بدء تشغيل السيرفر */
function initRealtime(httpServer) {
  const allowedOrigins = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);

  io = new Server(httpServer, {
    cors: {
      origin: allowedOrigins.length ? allowedOrigins : true,
    },
  });

  sessions.attachIo(io);

  io.on('connection', (socket) => {
    console.log(`🔌 اتصال لحظي جديد (${socket.id})`);
    // جهاز الكاشير بيبلّغ مين داخل عليه — حتى نعرف إنه الجلسة لسا مفتوحة (بالذاكرة بس)
    socket.on('staff-session', (msg) => {
      if (msg && typeof msg.token === 'string') sessions.bindSocket(socket, msg.token, msg.deviceName);
    });
    socket.on('staff-session-end', () => sessions.unbindSocket(socket));

    // جهاز الطباعة بيعرّف عن حاله — حتى توصله الفواتير "المستعجلة" مباشرة من جهاز الكاشير
    socket.on('printer-station', (on) => (on ? socket.join('printers') : socket.leave('printers')));

    // طباعة فورية: جهاز الكاشير بيبعت الفاتورة جاهزة (برقم محجوز مسبقاً) لجهاز الطباعة فوراً —
    // بدون ما يستنى السيرفر يسجّل الطلب بقاعدة البيانات. الحفظ بيكمل بالخلفية.
    socket.on('print-relay', (order, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      if (!socket.data.staffId) return reply({ ok: false, reason: 'no-session' }); // بس موظف داخل
      if (!order || typeof order !== 'object' || typeof order.order_no !== 'string' || !Array.isArray(order.items)) {
        return reply({ ok: false, reason: 'bad' });
      }
      const room = io.sockets.adapter.rooms.get('printers');
      const printers = room ? [...room].filter((id) => id !== socket.id).length : 0;
      if (!printers) return reply({ ok: false, reason: 'no-printer' });
      socket.to('printers').emit('print-order', { ...order, relay: true });
      reply({ ok: true, printers });
    });
    socket.on('disconnect', () => {
      sessions.unbindSocket(socket);
      console.log(`🔌 انقطع اتصال (${socket.id})`);
    });
  });

  return io;
}

/** بتستخدم من أي مسار (زي orders.js) لبث حدث لحظي لكل الشاشات المتصلة (المطبخ، الطلبات) */
function broadcast(event, payload) {
  if (io) io.emit(event, payload);
}

module.exports = { initRealtime, broadcast };
