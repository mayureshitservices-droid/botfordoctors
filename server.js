require("dotenv").config();
const express = require("express");
const { PrismaClient } = require("@prisma/client");
const { GoogleGenerativeAI } = require("@google/generative-ai");
const axios = require("axios");

const app = express();
app.use(express.json());

const prisma = new PrismaClient();
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

// --- 1. Database & Helper Functions ---

async function getOrCreateDoctor(instanceName) {
  let doctor = await prisma.doctor.findUnique({ where: { instanceName } });
  if (!doctor) {
    doctor = await prisma.doctor.create({
      data: { instanceName, name: `Clinic ${instanceName}` }
    });
  }
  return doctor;
}

// --- 2. Gemini Tool Definitions (Function Calling) ---

const tools = [
  {
    functionDeclarations: [
      {
        name: "check_availability",
        description: "Checks if a specific time slot is available or lists busy slots in a range.",
        parameters: {
          type: "OBJECT",
          properties: {
            instanceName: { type: "string" },
            startISO: { type: "string", description: "Start time in ISO format" },
            endISO: { type: "string", description: "End time in ISO format" }
          },
          required: ["instanceName", "startISO", "endISO"]
        }
      },
      {
        name: "create_appointment",
        description: "Books a new appointment for a patient.",
        parameters: {
          type: "OBJECT",
          properties: {
            instanceName: { type: "string" },
            patientName: { type: "string" },
            patientPhone: { type: "string" },
            startTimeISO: { type: "string" },
            endTimeISO: { type: "string" },
            description: { type: "string" }
          },
          required: ["instanceName", "patientName", "patientPhone", "startTimeISO", "endTimeISO"]
        }
      },
      {
        name: "cancel_appointment",
        description: "Cancels an existing appointment.",
        parameters: {
          type: "OBJECT",
          properties: {
            appointmentId: { type: "string" }
          },
          required: ["appointmentId"]
        }
      }
    ]
  }
];

// --- 3. Executable AI Functions ---

const functions = {
  check_availability: async ({ instanceName, startISO, endISO }) => {
    if (!startISO || !endISO) return { status: "missing_info", message: "Date/Time not provided in ISO format. Ask user for precise time." };
    const doctor = await getOrCreateDoctor(instanceName);
    const appointments = await prisma.appointment.findMany({
      where: {
        doctorId: doctor.id,
        status: { not: "cancelled" },
        startTime: { gte: new Date(startISO) },
        endTime: { lte: new Date(endISO) }
      },
      select: { startTime: true, endTime: true, patientName: true }
    });
    return appointments.length > 0
      ? { status: "busy", details: appointments.map(a => `${a.startTime.toISOString()} - ${a.endTime.toISOString()} (Busy)`) }
      : { status: "available" };
  },
  create_appointment: async ({ instanceName, patientName, patientPhone, startTimeISO, endTimeISO, description }) => {
    if (!patientName || !patientPhone || !startTimeISO) return { status: "missing_info", message: "Tell the user you still need their name, phone, date, and time to book." };
    const doctor = await getOrCreateDoctor(instanceName);
    const appointment = await prisma.appointment.create({
      data: {
        doctorId: doctor.id,
        patientName,
        patientPhone,
        startTime: new Date(startTimeISO),
        endTime: new Date(endTimeISO || startTimeISO),
        description: description || "",
        status: "scheduled"
      }
    });
    return { status: "success", appointmentId: appointment.id };
  },
  cancel_appointment: async ({ appointmentId }) => {
    await prisma.appointment.update({
      where: { id: appointmentId },
      data: { status: "cancelled" }
    });
    return { status: "cancelled" };
  },
  get_patient_appointments: async ({ instanceName, patientPhone }) => {
    const doctor = await prisma.doctor.findUnique({ where: { instanceName } });
    if (!doctor) return { error: "Clinic instance not found" };
    const targetPhone = patientPhone.replace(/[^0-9]/g, '').slice(-10);
    const appointments = await prisma.appointment.findMany({
      where: {
        doctorId: doctor.id,
        patientPhone: { contains: targetPhone },
        status: { not: "cancelled" }
      },
      orderBy: { startTime: 'desc' }
    });
    return { status: "success", count: appointments.length, appointments };
  },
  get_master_schedule: async ({ instanceName, targetDateISO }) => {
    const doctor = await prisma.doctor.findUnique({ where: { instanceName } });
    if (!doctor) return { error: "Clinic instance not found" };
    const target = targetDateISO ? new Date(targetDateISO) : new Date();
    const startOfDay = new Date(target.setHours(0,0,0,0));
    const endOfDay = new Date(target.setHours(23,59,59,999));
    const appointments = await prisma.appointment.findMany({
      where: {
        doctorId: doctor.id,
        startTime: { gte: startOfDay, lte: endOfDay },
        status: { not: "cancelled" }
      },
      orderBy: { startTime: 'asc' }
    });
    return { status: "success", count: appointments.length, date: startOfDay.toISOString().split('T')[0], appointments };
  },
  reschedule_appointment: async ({ appointmentId, newStartTimeISO, newEndTimeISO }) => {
    try {
      const updated = await prisma.appointment.update({
        where: { id: appointmentId },
        data: {
          startTime: new Date(newStartTimeISO),
          endTime: newEndTimeISO ? new Date(newEndTimeISO) : new Date(new Date(newStartTimeISO).getTime() + 60*60*1000)
        }
      });
      return { status: "success", updatedAppointment: updated };
    } catch (e) {
      return { error: "Failed to reschedule. Ensure appointment ID is correct." };
    }
  }
};

// --- 4. WhatsApp Outgoing Utility ---

async function sendWhatsAppMessage(number, text) {
  try {
    console.log(`[Sending WhatsApp] To: ${number}, Text: "${text.slice(0,50)}..."`);
    const res = await axios.post(process.env.WHATSAPP_API_URL, {
      number,
      text
    }, {
      headers: {
        'x-api-key': process.env.WHATSAPP_API_KEY,
        'Content-Type': 'application/json'
      }
    });

    const sentText = text.trim();
    if (sentText) {
      recentOutboundMessages.add(sentText);
      setTimeout(() => recentOutboundMessages.delete(sentText), 15000); // 15 seconds to ignore echoes
    }

    console.log(`[WhatsApp Success]`, res.data);
  } catch (error) {
    console.error(`[WhatsApp Error] ${JSON.stringify(error.response?.data || error.message)}`);
  }
}

// Memory store for recent messages
const conversationHistory = {};
const recentOutboundMessages = new Set();
const processedMessageIds = new Set();

// --- 5. Main Webhook Handler ---

const groqTools = [
  {
    type: "function",
    function: {
      name: "check_availability",
      description: "Check if a specific time slot is available or lists busy slots in a range.",
      parameters: {
        type: "object",
        properties: {
          instanceName: { type: "string", description: "Must exactly match the clinic instance" },
          startISO: { type: "string", description: "Start time in ISO format" },
          endISO: { type: "string", description: "End time in ISO format" }
        },
        required: ["instanceName"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "create_appointment",
      description: "Book a new appointment.",
      parameters: {
        type: "object",
        properties: {
          instanceName: { type: "string", description: "Must exactly match the clinic instance" },
          patientName: { type: "string" },
          patientPhone: { type: "string" },
          startTimeISO: { type: "string", description: "Start time in ISO format" },
          endTimeISO: { type: "string", description: "End time in ISO format" },
          description: { type: "string" }
        },
        required: ["instanceName"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "get_patient_appointments",
      description: "Lookup a patient's past or future appointments by their phone number.",
      parameters: {
        type: "object",
        properties: {
          instanceName: { type: "string" },
          patientPhone: { type: "string", description: "The patient's phone number without country code." }
        },
        required: ["instanceName", "patientPhone"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "get_master_schedule",
      description: "[ADMIN ONLY] Retrieve the master schedule for ALL appointments on a given date.",
      parameters: {
        type: "object",
        properties: {
          instanceName: { type: "string" },
          targetDateISO: { type: "string", description: "Target date in ISO format, e.g., 2026-04-10T00:00:00.000Z" }
        },
        required: ["instanceName"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "reschedule_appointment",
      description: "[ADMIN ONLY] Change the time of an existing appointment ID.",
      parameters: {
        type: "object",
        properties: {
          appointmentId: { type: "string", description: "The UUID of the appointment to move." },
          newStartTimeISO: { type: "string", description: "Start time in ISO format" },
          newEndTimeISO: { type: "string", description: "End time in ISO format" }
        },
        required: ["appointmentId", "newStartTimeISO"]
      }
    }
  }
];

// --- 5. Main Webhook Handler (Groq-Powered) ---

app.post("/webhook/whatsapp", async (req, res) => {
  const body = req.body;
  console.log(`[Incoming Webhook] Event: ${body.event || 'unknown'}`);
  res.sendStatus(200);

  if (body.event !== "messages.upsert" && body.event !== "message.received") return;

  try {
    const data = body.data || body;
    const msgObj = data.message || data;
    const key = data.key || msgObj.key || (body.raw && body.raw.key) || {};

    // 2. Identify the Number (The Simple Way)
    // We prioritize body.sender as it accurately identifies Rajiv even when the gateway is confused.
    const rawSender = body.sender || data.sender || key.participant || key.remoteJid || "";
    const senderNumber = rawSender.replace(/@(s\.whatsapp\.net|g\.us)$/, "");

    // 3. The Only Rule: Skip only if it is definitively the bot
    const BOT_NUMBER = "918956494348"; 
    if (senderNumber === BOT_NUMBER) {
      console.log(`[Webhook] Skipping: message is from the BOT itself (${senderNumber})`);
      return;
    }
    // Every other number (Rajiv and production patients) is PROCESSED.

    const messageText = body.message || msgObj.conversation || msgObj.text || msgObj.caption ||
      (msgObj.extendedTextMessage && msgObj.extendedTextMessage.text) ||
      msgObj.body || (typeof msgObj === 'string' ? msgObj : "");

    // --- ECHO CANCELLATION ---
    // If this exact message was just sent by us, ignore it to prevent infinite loops.
    const cleanMsg = messageText.trim();
    if (cleanMsg && recentOutboundMessages.has(cleanMsg)) {
      console.log(`[Webhook] Loop Prevented: Ignoring our own outbound echo ("${cleanMsg.slice(0, 30)}...")`);
      return;
    }

    if (!cleanMsg) return; // Ignore empty messages

    // --- DEDUPLICATION STRICT LOCK ---
    // Gateway fires multiple webhooks (e.g. received, status-update) for the exact same message.
    // This stops the bot from replying 2-3 times to a single user message.
    const msgHash = `${senderNumber}:${cleanMsg}`;
    if (processedMessageIds.has(msgHash)) {
      console.log(`[Webhook] Duplicate Drop: Prevented double-reply for "${cleanMsg.slice(0, 20)}..."`);
      return;
    }
    processedMessageIds.add(msgHash);
    setTimeout(() => processedMessageIds.delete(msgHash), 15000); // 15-second duplicate cooldown

    const instanceName = body.instance || data.instance || "default_clinic";

    console.log(`[Webhook Details] From: ${senderNumber}, Msg: "${cleanMsg.slice(0, 100)}", Instance: ${instanceName}`);

    // Consolidated History Reset Logic
    const isGreeting = ["hi", "hello", "namaste", "hey", "hi there"].includes(messageText.toLowerCase().trim());
    if (isGreeting || !conversationHistory[senderNumber]) {
      console.log(`[Memory] Resetting history for ${senderNumber} due to greeting/new session.`);
      conversationHistory[senderNumber] = [];
    }
    
    // Add Message to History
    conversationHistory[senderNumber].push({ role: "user", content: messageText });
    
    // Keep last 30 turns
    if (conversationHistory[senderNumber].length > 30) {
      conversationHistory[senderNumber] = conversationHistory[senderNumber].slice(-30);
    }

    // 2. Groq AI Interaction - Dual Routing
    const DOCTOR_NUMBER = "918888527854"; 
    const isDoctor = (senderNumber === DOCTOR_NUMBER) || (senderNumber === "8888527854");

    let systemPrompt = "";
    if (isDoctor) {
      systemPrompt = `You are the executive administrative assistant for Dr. XYZ. 
Today's date and time is: ${new Date().toISOString()}. 
Clinic Instance: ${instanceName}. 

CRITICAL INSTRUCTIONS:
- You are strictly assisting the Doctor. Provide concise, professional responses.
- Use your tools to check the master schedule, reschedule appointments, and manage the clinic's workflow.
- If the Doctor asks for today's schedule, use the get_master_schedule tool immediately.
- IMPORTANT: Use only the formal Tool Calling API. Never output raw function calls like "function=..." in your text response.
- Never output XML tags like <function> or <tool>. Output standard text.`;
    } else {
      systemPrompt = `You are a helpful and professional clinic assistant. 
Today's date and time is: ${new Date().toISOString()}. 
Clinic Instance: ${instanceName}. 

CRITICAL INSTRUCTIONS:
- Reply in the language the user is speaking (English/Hindi/Marathi).
- To book an appointment, you MUST HAVE: Patient Name, Phone Number, Date and Time.
- If a patient asks about their existing or past appointments, you MUST use the get_patient_appointments tool passing their number.
- If info is missing, ask for it nicely.
- IMPORTANT: Use only the formal Tool Calling API. NEVER output raw function calls like "function=..." in your text response.
- NEVER output XML tags like <function> or <tool>. 
- Keep responses concise and friendly.`;
    }

    let messages = [
      { role: "system", content: systemPrompt },
      ...conversationHistory[senderNumber]
    ];

    const groqPayload = {
      model: "llama-3.3-70b-versatile",
      messages: messages,
      tools: groqTools,
      tool_choice: "auto"
    };

    let resAI = await axios.post("https://api.groq.com/openai/v1/chat/completions", groqPayload, {
      headers: {
        'Authorization': `Bearer ${process.env.GROQ_API_KEY}`,
        'Content-Type': 'application/json'
      },
      timeout: 15000
    });

    let aiMessage = resAI.data.choices[0].message;
    console.log(`[AI Response] Text: "${aiMessage.content}", Tool Calls: ${aiMessage.tool_calls ? 'YES' : 'NO'}`);

    // --- FALLBACK: If AI outputs function=... in text instead of using formal tool calls ---
    if (!aiMessage.tool_calls && aiMessage.content && aiMessage.content.includes("function=")) {
      const match = aiMessage.content.match(/function=([a-z_]+)({.*})/);
      if (match) {
        console.log(`[AI Fallback] Detected hallucinated raw function call: ${match[1]}`);
        aiMessage.tool_calls = [{
          id: `call_${Date.now()}`,
          type: "function",
          function: {
            name: match[1],
            arguments: match[2]
          }
        }];
      }
    }

    if (aiMessage.tool_calls) {
      // 1. Add assistant message with tool calls to conversation
      messages.push(aiMessage);

      // 2. Execute each tool call
      for (const toolCall of aiMessage.tool_calls) {
        const functionName = toolCall.function.name;
        const argsStr = toolCall.function.arguments || "{}"; 
        console.log(`[Executing Function Raw Args] ${functionName}`, argsStr);
        const args = JSON.parse(argsStr);
        console.log(`[Executing Function Parsed Args] ${functionName}`, args);

        let result;
        try {
          if (functions[functionName]) {
             result = await functions[functionName](args);
          } else {
             result = { error: "function not mapped" };
          }
        } catch(e) {
          console.error(`[Function Error] ${e.message}`);
          result = { error: e.message };
        }

        // 3. Add tool result to conversation
        console.log(`[Function Result] ${functionName}`, result);
        messages.push({
          role: "tool",
          tool_call_id: toolCall.id,
          name: functionName,
          content: JSON.stringify(result)
        });
      }

      // 4. Second request to Groq with tool results to get final user-friendly response
      const secondPayload = {
        model: "llama-3.3-70b-versatile",
        messages: messages
      };
      
      resAI = await axios.post("https://api.groq.com/openai/v1/chat/completions", secondPayload, {
        headers: {
          'Authorization': `Bearer ${process.env.GROQ_API_KEY}`,
          'Content-Type': 'application/json'
        },
        timeout: 15000
      });
      aiMessage = resAI.data.choices[0].message;
      console.log(`[AI Final Response] Text: "${aiMessage.content}"`);
    }

    const finalReply = aiMessage.content;
    if (finalReply) {
      conversationHistory[senderNumber].push({ role: "assistant", content: finalReply });
      // 3. Send Reply back to patient
      await sendWhatsAppMessage(senderNumber, finalReply);
    }

  } catch (error) {
    console.error("[Webhook Error]", error.response?.data || error.message);
  }
});

// --- 6. Legacy / Internal Routes ---

app.get("/api/appointments", async (req, res) => {
  try {
    const { instanceName } = req.query;
    if (!instanceName) return res.status(400).json({ error: "instanceName required" });
    const doctor = await getOrCreateDoctor(instanceName);
    const appointments = await prisma.appointment.findMany({
      where: { doctorId: doctor.id },
      orderBy: { startTime: "asc" }
    });
    res.json({ appointments });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server active on port ${PORT}...`));
