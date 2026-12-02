function handleNewLead(thread, msg, classification, brand, memory, forwardedByEmail) {
  var subject = msg.getSubject() || "";
  var body = msg.getPlainBody() || "";
  var from = msg.getFrom() || "";
  var threadId = thread.getId();
  var senderInfo = analyzeEmailSender(subject, body, from);
  var leadEmail = senderInfo.replyTo;
  var leadName = senderInfo.name || classification.name || "";

  if (!leadEmail || isInternalEmail(leadEmail)) {
    handleUnsureEmail(thread, subject, body, from, "Could not determine external lead email");
    return;
  }

  // Duplicate detection: the same person often submits both the popup and the
  // contact form. Check script properties (active sequence) and the Leads sheet
  // (contacted within 14 days) before doing anything — no email, no new row.
  var existingLead = findActiveLead(leadEmail);
  if (existingLead) {
    Logger.log("DUPLICATE LEAD: " + leadEmail + " already contacted. Skipping thread " + threadId);
    appendLeadNote(leadEmail, "Additional form submission received (duplicate skipped): " + subject);
    logAction(from, subject, "lead", "duplicate_skipped", leadName, leadEmail,
      "Duplicate submission — already contacted in a previous thread. No email sent.");
    thread.addLabel(getOrCreateLabel(CONFIG.LABEL_LEAD));
    thread.markRead();
    return;
  }

  var tzRegion = detectTimezoneRegion(body + " " + from + " " + leadEmail);
  var slotsDetailed = getAvailableSlotsDetailed(tzRegion);

  var drafted = draftLeadReply({
    mode: "new",
    classification: classification,
    brand: brand,
    leadName: leadName,
    leadEmail: leadEmail,
    body: body,
    slotsDetailed: slotsDetailed,
    tzRegion: tzRegion,
    memory: memory
  });

  var bccList = [CONFIG.MANAGER];
  if (forwardedByEmail && forwardedByEmail !== CONFIG.MANAGER) bccList.push(forwardedByEmail);

  if (forwardedByEmail) {
    sendEmail({ to: leadEmail, subject: drafted.subject, body: drafted.body, bcc: bccList.join(",") });
  } else {
    // Direct inbound: reply in-thread so the lead's next reply lands in the same thread.
    sendReplyToMessage(msg, drafted.body, { bcc: bccList.join(",") });
  }

  appendObjectRow("Leads", {
    "Date": isoNow(),
    "Name": leadName,
    "Email": leadEmail,
    "Brand": brand,
    "Service": classification.service_interest || "",
    "Status": "contacted",
    "LastContact": isoNow(),
    "SourceSubject": subject,
    "LastEmailDateTime": isoNow(),
    "LastEmailSubject": subject,
    "Notes": "Initial Sarah reply sent. TZ: " + tzRegion,
    "ThreadId": threadId,
    "FollowUpCount": "0",
    "FollowUpSentAt": isoNow(),
    "TzRegion":      tzRegion,
    "OfferedSlots":  slotsDetailed.map(function(s) { return s.label; }).join("\n")
  });

  // HubSpot: create the deal, then write the id back onto the row just added.
  try {
    var dealId = createHubspotDeal({ name: leadName, company: classification.company || "", service: classification.service_interest, email: leadEmail, brand: brand });
    if (dealId) {
      var newRow = findLeadSheetRowByEmail(leadEmail);
      if (newRow) setByHeader(newRow.sheet, newRow.rowIndex, newRow.map, "HubSpotDealId", dealId);
    }
  } catch (hsErr) {
    Logger.log("HubSpot deal creation error for " + leadEmail + ": " + hsErr);
  }

  thread.addLabel(getOrCreateLabel(CONFIG.LABEL_LEAD));
  thread.addLabel(getOrCreateLabel(CONFIG.LABEL_FOLLOWUP));
  thread.markRead();

  updateMemoryBrief("LEAD", "New lead " + leadName + " <" + leadEmail + "> for " + brand + ": " + (classification.service_interest || "unspecified service"));
  logAction(from, subject, "lead", "replied", "", leadEmail, "Initial reply sent with coded calendar slots");
}

function handleLeadReply(thread, memory) {
  var messages = thread.getMessages();
  var threadId = thread.getId();

  // Find the last message from the external lead — not Sarah, not internal team.
  var lastMsg = null;
  for (var i = messages.length - 1; i >= 0; i--) {
    var mEmail = extractEmail(messages[i].getFrom() || "");
    if (mEmail !== CONFIG.FROM_EMAIL && !isInternalEmail(mEmail)) {
      lastMsg = messages[i];
      break;
    }
  }
  if (!lastMsg) {
    Logger.log("handleLeadReply: no external lead message in thread " + threadId + ", skipping");
    return;
  }

  var from = lastMsg.getFrom() || "";
  var body = lastMsg.getPlainBody() || "";
  var subject = lastMsg.getSubject() || "";

  // Find lead data from the Leads sheet. Try threadId first (direct inbound leads);
  // fall back to email for forwarded leads where the reply arrives in a different thread.
  var fromEmail = extractEmail(from);
  var leadRow = findLeadSheetRowByThreadId(threadId) || findLeadSheetRowByEmail(fromEmail);

  var replyToEmail = leadRow ? leadRow.email : fromEmail;
  var brand        = leadRow ? (leadRow.brand || DEFAULT_BRAND) : DEFAULT_BRAND;
  var name         = leadRow ? leadRow.name : "";
  var replyCount   = leadRow ? leadRow.replyCount : 0;

  var storedTz = (leadRow && leadRow.tzRegion) ? leadRow.tzRegion : "";
  var tzRegion = storedTz || detectTimezoneRegion(body + " " + from + " " + replyToEmail);
  var offeredTime = extractOfferedTime(body);
  var slotsDetailed = getAvailableSlotsDetailed(tzRegion);
  var storedSlots = (leadRow && leadRow.offeredSlots) ? leadRow.offeredSlots : "";
  var priorOfferedSlots = [];
  if (storedSlots) {
    priorOfferedSlots = storedSlots.split(/\n/).filter(function(l) { return l.trim(); }).map(function(label) {
      return { label: label.trim() };
    });
  }
  var threadContext = buildThreadContext(messages);

  var drafted;
  try {
    drafted = draftLeadReply({
      mode: "reply",
      brand: brand,
      leadName: name,
      leadEmail: replyToEmail,
      body: body,
      threadContext: threadContext,
      slotsDetailed: slotsDetailed,
      tzRegion: tzRegion,
      offeredTime: offeredTime,
      priorOfferedSlots: priorOfferedSlots,
      memory: memory
    });
  } catch(draftErr) {
    Logger.log("handleLeadReply: draftLeadReply failed for " + replyToEmail + ": " + draftErr);
    sendEmail({
      to: CONFIG.ESCALATION_TO,
      cc: CONFIG.ESCALATION_CC,
      subject: "Sarah needs help with lead reply: " + subject,
      body: "Hi,\n\nSarah could not process this lead reply automatically. Please handle it manually.\n\n" +
            "Lead: " + replyToEmail + "\nSubject: " + subject + "\n\nTheir message:\n" +
            body.substring(0, 800) + "\n\nSarah"
    });
    logAction(from, subject, "lead", "escalated_draft_failed", "", replyToEmail,
      "draftLeadReply failed: " + draftErr);
    thread.markRead();
    return;
  }

  sendReplyToMessage(lastMsg, drafted.body, { bcc: CONFIG.MANAGER });

  // Increment reply count in the sheet.
  replyCount = replyCount + 1;
  if (leadRow) {
    setByHeader(leadRow.sheet, leadRow.rowIndex, leadRow.map, "ReplyCount", String(replyCount));
    if (threadId && leadRow.threadId !== threadId) {
      setByHeader(leadRow.sheet, leadRow.rowIndex, leadRow.map, "ThreadId", threadId);
    }
    if (tzRegion && !leadRow.tzRegion) {
      setByHeader(leadRow.sheet, leadRow.rowIndex, leadRow.map, "TzRegion", tzRegion);
    }
    if (slotsDetailed.length > 0) {
      setByHeader(leadRow.sheet, leadRow.rowIndex, leadRow.map, "OfferedSlots",
        slotsDetailed.map(function(s) { return s.label; }).join("\n"));
    }
  }

  // After LEAD_ESCALATE_AFTER_ROUNDS back-and-forths with no booking,
  // quietly notify the team so a human can decide whether to step in.
  var threshold = CONFIG.LEAD_ESCALATE_AFTER_ROUNDS || 3;
  if (!drafted.booking && replyCount >= threshold) {
    try {
      sendEmail({
        to: CONFIG.ESCALATION_TO,
        cc: CONFIG.ESCALATION_CC,
        subject: "Lead update (" + replyCount + " rounds): " + subject,
        body: "Hi,\n\nThis lead has gone back and forth " + replyCount + " times without booking a meeting. You may want to review or take over.\n\n" +
              "Lead: " + replyToEmail + "\nSubject: " + subject + "\n\nLatest message:\n" + body.substring(0, 800) + "\n\nSarah"
      });
      logAction(from, subject, "lead", "escalated_to_team",
        "", replyToEmail, "Escalated after " + replyCount + " rounds with no booking.");
    } catch(escalErr) {
      Logger.log("Escalation notify error: " + escalErr);
    }
  }

  if (drafted.booking) {
    updateLeadStatus(replyToEmail, "booked", "Meeting booked: " + drafted.booking.start + " (event " + drafted.booking.eventId + ")");

    if (leadRow && leadRow.dealId) {
      moveHubspotDealStage(leadRow.dealId, CONFIG.HUBSPOT_STAGE_INTRO_MEETING);
    }

    logAction(from, subject, "lead", "meeting_booked", "", replyToEmail,
      "Calendar invite sent for " + drafted.booking.start + ". Guests: " + drafted.booking.guests.join(", "));
    updateMemoryBrief("BOOKING", "Meeting booked for " + replyToEmail + " at " + drafted.booking.start);
    try { thread.removeLabel(getOrCreateLabel(CONFIG.LABEL_FOLLOWUP)); } catch(le) {}
  } else {
    updateLeadStatus(replyToEmail, "replied", "Lead replied. Offered time: " + (offeredTime || "none"));
    logAction(from, subject, "lead", "contextual_reply", "", replyToEmail, "Replied to lead reply");
    updateMemoryBrief("REPLY", "Lead reply handled for " + replyToEmail + ". Offered time: " + (offeredTime || "none"));
  }

  thread.addLabel(getOrCreateLabel(CONFIG.LABEL_LEAD));
  thread.markRead();
}

// Returns the last few messages of a thread as plain text, newest last,
// so Claude has conversation context when processing a lead reply.
function buildThreadContext(messages) {
  var take = Math.min(messages.length, 4);
  var parts = [];
  for (var i = messages.length - take; i < messages.length - 1; i++) {
    var m = messages[i];
    var mFrom = m.getFrom() || "";
    var mBody = (m.getPlainBody() || "").substring(0, 600);
    parts.push("[" + mFrom + "]\n" + mBody);
  }
  return parts.join("\n\n---\n\n");
}

// ---- Single tool-use call that drafts the lead email, and books a real
// calendar invite if the lead confirms a slot. Uses the reply_to_lead /
// book_meeting tools from 10_Tool_Registry.js.
function draftLeadReply(opts) {
  var target = TARGET_TZ[opts.tzRegion] || TARGET_TZ.US;
  var system = buildEmailSystem(opts.memory, opts.brand);
  var slotLabels = opts.slotsDetailed.map(function(s) { return s.label; });

  var slotBlock = slotLabels.length > 0
    ? "Available slots (use verbatim, do not alter):\n" + slotLabels.join("\n") + "\n\nOr book directly: " + CONFIG.CALENDLY
    : "No open slots right now. Offer: " + CONFIG.CALENDLY;

  var userPrompt;
  var tools;
  // For new leads: force reply_to_lead (never book on first contact).
  // For replies: also force reply_to_lead — Claude may additionally call
  // book_meeting in the same turn, but a reply email is always required.
  var toolChoice = { type: "tool", name: "reply_to_lead" };

  if (opts.mode === "new") {
    tools = [LEAD_TOOLS[0]]; // reply_to_lead only — never book on first contact
    userPrompt =
      "Write the first reply to this inbound lead using the reply_to_lead tool.\n\n" +
      "Brand: " + opts.brand + "\nLead name: " + (opts.leadName || "there") +
      "\nInterest: " + (opts.classification.service_interest || "their inquiry") +
      "\nTimezone to use: " + target.nice + "\n\n" +
      slotBlock + "\n\n" +
      "Their message:\n" + opts.body.substring(0, 1400) + "\n\n" +
      "Max 90 words before the sign-off. 2 short paragraphs max before slots.";

  } else {
    tools = LEAD_TOOLS; // reply_to_lead + book_meeting

    var contextBlock = opts.threadContext
      ? "Conversation so far (oldest first):\n" + opts.threadContext + "\n\n"
      : "";

    var bookingInstruction;
    if (opts.offeredTime) {
      // Try to find a free slot specifically within the lead's offered window.
      var windowSlot = null;
      try { windowSlot = findSlotForWindow(opts.offeredTime, opts.tzRegion); } catch(wse) {
        Logger.log("findSlotForWindow error: " + wse);
      }

      if (windowSlot) {
        // Inject the window slot at the front so Claude sees it first.
        var alreadyPresent = opts.slotsDetailed.some(function(s) { return s.label === windowSlot.label; });
        if (!alreadyPresent) opts.slotsDetailed = [windowSlot].concat(opts.slotsDetailed);

        bookingInstruction =
          "The lead is available: \"" + opts.offeredTime + "\".\n" +
          "A free calendar slot has been found within their window: " + windowSlot.label + ".\n" +
          "Call book_meeting with exactly this slot label: \"" + windowSlot.label + "\".\n" +
          "The reply_to_lead body must confirm this specific booked time " +
          "(e.g. 'I've sent a calendar invite for " + windowSlot.label + "') — " +
          "do NOT list calendar slots in this reply.\n";
      } else {
        bookingInstruction =
          "The lead indicated availability: \"" + opts.offeredTime + "\".\n" +
          "Find the earliest slot below that falls within their offered window. " +
          "If one matches (same day, time within the range), call book_meeting with it. " +
          "If booking, the reply must confirm the booked time — do NOT list slots again.\n" +
          "If no slot falls within their window, acknowledge their availability " +
          "and offer the closest available alternatives or the Calendly link.\n";
      }
    } else {
      // No specific time — but check for booking intent words like "I agree",
      // "send me the invite", "let's do it", "confirmed", "that works for me".
      // Inject the previously-offered slots so Claude can match a vague "yes"
      // to the actual slot instead of trying to match against a fresh list.
      var priorSlotBlock = "";
      if (opts.priorOfferedSlots && opts.priorOfferedSlots.length > 0) {
        var priorLabels = opts.priorOfferedSlots.map(function(s) { return s.label; });
        priorSlotBlock =
          "Slots previously offered to this lead (use one of these EXACT labels if booking):\n" +
          priorLabels.join("\n") + "\n\n";
      }

      bookingInstruction =
        priorSlotBlock +
        "Lead has not specified an exact time. HOWEVER: if the lead clearly agrees to one of the slots " +
        "previously offered in this conversation (e.g. says 'I agree', 'that works', 'send the invite', " +
        "'confirmed', 'let's do it', 'sounds good') — pick the slot they were most recently offered from " +
        "the previously offered list above and call book_meeting with its EXACT label. If you book, the " +
        "reply_to_lead body must confirm the booked time and NOT list slots again. If the intent is " +
        "genuinely ambiguous, just offer the current available slots again.\n";
    }

    userPrompt =
      "A lead replied. Write a helpful response using the reply_to_lead tool.\n\n" +
      "Brand: " + opts.brand + " | Lead: " + (opts.leadName || "there") + " | Timezone: " + target.nice + "\n\n" +
      contextBlock +
      bookingInstruction + "\n" +
      slotBlock + "\n\n" +
      "Their latest message:\n" + opts.body.substring(0, 1400) + "\n\n" +
      "Keep it warm and brief. Max 85 words before sign-off. " +
      "IMPORTANT: if the lead mentions a colleague's email address and asks to include them, " +
      "add it to additional_guests in the book_meeting call.";
  }

  try {
    var result = callClaudeTools(userPrompt, tools, system, "claude-sonnet-4-6", toolChoice);

    var replyCall = result.toolCalls.filter(function(c) { return c.name === "reply_to_lead"; })[0];
    var bookCall  = result.toolCalls.filter(function(c) { return c.name === "book_meeting"; })[0];

    if (!replyCall || !replyCall.input || !replyCall.input.body) {
      throw new Error("reply_to_lead tool did not return usable input");
    }

    var out = {
      subject: stripMarkdown(replyCall.input.subject || ("Re: " + (opts.leadName || ""))),
      body: stripMarkdown(replyCall.input.body),
      booking: null
    };

    if (bookCall && bookCall.input && bookCall.input.chosen_slot) {
      var matchedSlot = findSlotByLabel(opts.slotsDetailed, bookCall.input.chosen_slot);

      // If the slot isn't in the fresh list, check the previously-offered slots
      // stored in the sheet — the lead may be confirming a slot from an earlier email.
      if (!matchedSlot && opts.priorOfferedSlots && opts.priorOfferedSlots.length > 0) {
        matchedSlot = findSlotByLabel(opts.priorOfferedSlots, bookCall.input.chosen_slot);
        if (matchedSlot) {
          Logger.log("BOOKING: matched prior offered slot for " + opts.leadEmail + ": " + matchedSlot.label);
        }
      }

      if (!matchedSlot) {
        Logger.log("BOOKING SKIPPED: chosen_slot '" + bookCall.input.chosen_slot + "' did not match any offered slot for " + opts.leadEmail);
      } else {
        try {
          var meetingTitle = bookCall.input.meeting_title || (opts.brand + " Intro Call - " + (opts.leadName || opts.leadEmail));
          var extraGuests = bookCall.input.additional_guests || [];
          out.booking = createLeadMeeting(matchedSlot, meetingTitle, opts.leadEmail, extraGuests);
        } catch (bookErr) {
          Logger.log("BOOKING ERROR for " + opts.leadEmail + ": " + bookErr);
        }
      }
    }

    return out;
  } catch (e) {
    Logger.log("draftLeadReply error: " + e);
    throw e;
  }
}

function generateFollowUp(data, num) {
  var tones = [
    "friendly and light, no pressure",
    "warm and concise, a little more direct",
    "brief final note, leave the door open"
  ];

  // Use the stored timezone from first contact if available; fall back to detection.
  var tzRegion = data.tzRegion || detectTimezoneRegion((data.leadEmail || "") + " " + (data.subject || ""));
  var slotsDetailed = [];
  try { slotsDetailed = getAvailableSlotsDetailed(tzRegion); } catch(e) {}
  var slotLabels = slotsDetailed.map(function(s) { return s.label; });
  var slotBlock = slotLabels.length > 0
    ? "\n\nHere are a few times that still work:\n" + slotLabels.join("\n") + "\n\nOr book directly: " + CONFIG.CALENDLY
    : "\n\nYou can also book directly here: " + CONFIG.CALENDLY;

  var prompt =
    "You are Sarah, client services at " + data.brand + ".\n" +
    "Write follow-up #" + num + " to a lead who has not replied to your first email.\n" +
    "Tone: " + (tones[num - 1] || tones[2]) + "\n" +
    "Lead: " + (data.leadName || "there") + "\n" +
    "What they enquired about: " + (data.service || data.subject) + "\n\n" +
    "Reference what the lead actually asked about, never the email subject line or form name.\n" +
    "Max 45 words. No em dashes. No bullet points. Plain text only.\n" +
    "Sign off: Sarah | " + data.brand + "\n" +
    "Do NOT include calendar slots or a Calendly link in your text — they are appended automatically.\n" +
    "Write the email body only (warm opening paragraph + sign-off).";

  try {
    return stripMarkdown(callClaude(prompt, "claude-haiku-4-5-20251001")) + slotBlock;
  } catch(e) {
    return "Hi " + (data.leadName || "there") + ",\n\nJust following up to make sure my previous email didn't get lost." +
      slotBlock + "\n\nSarah | " + data.brand;
  }
}

function extractOfferedTime(body) {
  var prompt =
    "Does this email indicate a specific day or time window when the sender is available for a meeting?\n\n" +
    "Return a short plain-text phrase if the sender names a specific day and/or time range " +
    "(e.g. 'Tuesday 10AM-3PM CET', 'Monday at 2pm ET', 'Wednesday morning 9-11am').\n" +
    "Return exactly: none — if the preference is too vague to schedule from " +
    "('next week', 'mornings', 'anytime', 'I'm generally flexible', 'this week').\n\n" +
    "Email:\n" + (body || "").substring(0, 700);
  try {
    var r = callClaude(prompt, "claude-haiku-4-5-20251001").trim();
    return (r.toLowerCase() === "none" || r.length < 4) ? null : r;
  } catch(e) { return null; }
}

// Returns the active lead record if this email is already tracked in the Leads
// sheet (contacted within the last 14 days). Returns null for genuinely new leads.
function findActiveLead(email) {
  if (!email) return null;
  var needle = email.toLowerCase();
  try {
    var sheet = getSheet("Leads");
    if (!sheet) return null;
    var rows = sheet.getDataRange().getValues();
    var map = headerMap(rows[0]);
    var cutoff = new Date().getTime() - 14 * 24 * 3600000;
    for (var j = 1; j < rows.length; j++) {
      if ((val(rows[j], map, "Email") || "").toLowerCase() !== needle) continue;
      var lastContact = val(rows[j], map, "LastEmailDateTime") || val(rows[j], map, "LastContact") || "";
      if (lastContact && new Date(lastContact).getTime() > cutoff) {
        return {
          leadEmail: email,
          leadName:  val(rows[j], map, "Name") || "",
          subject:   val(rows[j], map, "SourceSubject") || "",
          brand:     val(rows[j], map, "Brand") || "",
          fromSheet: true
        };
      }
    }
  } catch(e) {
    Logger.log("findActiveLead error: " + e);
  }
  return null;
}

// Appends a note to the most recent Leads row for this email without
// changing the status, so duplicate submissions leave a paper trail.
function appendLeadNote(email, note) {
  try {
    if (!email || !note) return;
    var sheet = getSheet("Leads");
    if (!sheet) return;
    var rows = sheet.getDataRange().getValues();
    var map = headerMap(rows[0]);
    for (var i = rows.length - 1; i >= 1; i--) {
      if ((val(rows[i], map, "Email") || "").toLowerCase() !== email.toLowerCase()) continue;
      var existing = val(rows[i], map, "Notes") || "";
      setByHeader(sheet, i + 1, map, "Notes",
        existing ? existing + "\n" + isoNow() + ": " + note : isoNow() + ": " + note);
      return;
    }
  } catch(e) {
    Logger.log("appendLeadNote error: " + e);
  }
}

function updateLeadStatus(email, status, note) {
  try {
    if (!email) return;
    var sheet = getSheet("Leads");
    var data = sheet.getDataRange().getValues();
    var map = headerMap(data[0]);
    for (var i = data.length - 1; i >= 1; i--) {
      if ((val(data[i], map, "Email") || "").toLowerCase() === email.toLowerCase()) {
        setByHeader(sheet, i + 1, map, "Status", status);
        setByHeader(sheet, i + 1, map, "LastContact", isoNow());
        if (note) setByHeader(sheet, i + 1, map, "Notes", note);
        return;
      }
    }
  } catch(e) { Logger.log("updateLeadStatus error: " + e); }
}
