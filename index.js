import pkg from 'whatsapp-web.js';
import qrcode from 'qrcode-terminal';
import { MongoClient } from 'mongodb';
import dotenv from 'dotenv';

dotenv.config();

const { Client, LocalAuth } = pkg;

const MONGODB_URI = process.env.MONGODB_URI;
const TEACHER_PHONE = process.env.TEACHER_WHATSAPP_PHONE;
const POLLING_INTERVAL = parseInt(process.env.POLLING_INTERVAL || '4000', 10);

if (!MONGODB_URI) {
  console.error('❌ MONGODB_URI is not defined in environment variables.');
  process.exit(1);
}

if (!TEACHER_PHONE) {
  console.error('❌ TEACHER_WHATSAPP_PHONE is not defined in environment variables.');
  process.exit(1);
}

console.log('🏁 Starting WhatsApp Parent-Teacher Bridge Microservice...');

// Initialize MongoDB Client
const mongoClient = new MongoClient(MONGODB_URI);
let db = null;

async function connectDB() {
  try {
    await mongoClient.connect();
    db = mongoClient.db();
    console.log('✅ Connected to MongoDB Database successfully!');
  } catch (err) {
    console.error('❌ Failed to connect to MongoDB:', err);
    setTimeout(connectDB, 5000); // retry
  }
}
await connectDB();

// Initialize WhatsApp Web Client
const client = new Client({
  authStrategy: new LocalAuth({ dataPath: './session' }),
  puppeteer: {
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-accelerated-2d-canvas',
      '--no-first-run',
      '--no-zygote',
      '--single-process',
      '--disable-gpu'
    ]
  }
});

// Generate QR code in terminal for linked devices
client.on('qr', (qr) => {
  console.log('\n📱 Scan the QR Code below using your WhatsApp Linked Devices:');
  qrcode.generate(qr, { small: true });
  console.log('⏳ Waiting for scan...');
});

client.on('ready', () => {
  console.log('🚀 WhatsApp Client is logged in and ready to forward messages!');
  startPollingLoop(); // Start database check loop only when WhatsApp is ready
});

client.on('auth_failure', (msg) => {
  console.error('❌ WhatsApp Authentication failure:', msg);
});

client.on('disconnected', (reason) => {
  console.warn('⚠️ WhatsApp Client disconnected:', reason);
});

// ────────────── FLOW 1: Parent to Teacher (DB Polling) ──────────────
let isPolling = false;

async function checkPendingMessages() {
  if (isPolling || !db) return;
  isPolling = true;

  try {
    // Find messages sent by parents/students that have not been sent to WhatsApp yet
    const pendingMessages = await db.collection('messages').find({
      sender_role: { $in: ['parent', 'student'] },
      sent_to_whatsapp: { $ne: true }
    }).sort({ timestamp: 1 }).toArray();

    for (const msg of pendingMessages) {
      console.log(`✉️ Found pending message from parent for student: ${msg.receiver_id || msg.sender_id}`);

      // Try to fetch student metadata to show class/roll
      let studentInfo = '';
      try {
        const studentId = msg.receiver_id || msg.sender_id;
        const student = await db.collection('users').findOne({ id: studentId });
        if (student) {
          studentInfo = `\n🎓 *শিক্ষার্থী:* ${student.name || 'N/A'} (শ্রেণি: ${student.student_class || 'N/A'}, রোল: ${student.student_roll || 'N/A'})`;
        }
      } catch (e) {
        console.warn('⚠️ Could not fetch student details:', e.message);
      }

      // Format WhatsApp notification
      const formattedMsg = `🔔 *247School - নতুন বার্তা*\n\n` +
                           `👤 *অভিভাবক:* ${msg.sender_name || 'প্যারেন্ট'}${studentInfo}\n` +
                           `💬 *বার্তা:* "${msg.message}"\n\n` +
                           `⚠️ _উত্তর দেওয়ার জন্য এই মেসেজটি সিলেক্ট করে Reply দিন।_\n` +
                           `[RefID: ${msg.receiver_id || msg.sender_id}]`;

      // Send to teacher's phone
      const whatsappId = `${TEACHER_PHONE}@c.us`;
      await client.sendMessage(whatsappId, formattedMsg);

      // Mark message as sent to WhatsApp in database
      await db.collection('messages').updateOne(
        { _id: msg._id },
        { $set: { sent_to_whatsapp: true } }
      );

      console.log(`✅ Message forwarded to WhatsApp for student: ${msg.receiver_id || msg.sender_id}`);
    }
  } catch (err) {
    console.error('❌ Error checking pending messages:', err);
  } finally {
    isPolling = false;
  }
}

function startPollingLoop() {
  console.log(`⏱️ Starting DB polling check every ${POLLING_INTERVAL / 1000} seconds...`);
  setInterval(checkPendingMessages, POLLING_INTERVAL);
}

// ────────────── FLOW 2: Teacher to Parent (WhatsApp Reply Listener) ──────────────
client.on('message', async (msg) => {
  try {
    const senderNumber = msg.from.split('@')[0];
    
    // Only accept messages from the configured teacher phone number
    if (senderNumber !== TEACHER_PHONE) return;

    // We only process replies (messages that quote a previous bot message)
    if (msg.hasQuotedMsg) {
      const quotedMsg = await msg.getQuotedMessage();
      
      // Extract the RefID (Student/Parent ID) from the bottom of the quoted message
      const refMatch = quotedMsg.body.match(/\[RefID:\s*([a-zA-Z0-9_-]+)\]/);
      
      if (refMatch) {
        const studentId = refMatch[1];
        const replyText = msg.body;

        console.log(`📥 Received reply from teacher for student: ${studentId}`);

        // Insert teacher reply document into database
        const replyDoc = {
          sender_id: 'teacher',
          sender_name: 'Teacher / Admin',
          sender_role: 'teacher',
          receiver_id: studentId,
          receiver_name: 'Parent / Guardian',
          receiver_role: 'parent',
          message: replyText,
          timestamp: new Date(),
          sent_to_whatsapp: true // Set to true so we don't poll it back!
        };

        await db.collection('messages').insertOne(replyDoc);
        console.log(`✅ Teacher reply saved in Database for student: ${studentId}`);
        
        // Send a checkmark reply to the teacher to confirm delivery
        await msg.reply('✅ আপনার উত্তরটি সফলভাবে অভিভাবকের কাছে পাঠানো হয়েছে।');
      }
    }
  } catch (err) {
    console.error('❌ Error handling incoming teacher reply:', err);
  }
});

client.initialize();
