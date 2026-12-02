function checkLeads() {
  Logger.log("=== checkLeads START ===");
  ensureAllSheets();

  var instructions = loadInstructions();
  var knowledge = loadKnowledge();
  var sessionLog = [];
  var processedLabel = getOrCreateLabel(CONFIG.LABEL_PROCESSED);

  rescueForwardedLeadsFromSpam();

  // Check for manager replies to previous "unsure" escalations. If Pepijn
  // (or another team member) replied saying "this is a normal lead, contact
  // them", Sarah re-runs the normal lead flow on the original message.
  try {
    handleManagerUnsureReplies();
  } catch (murErr) {
    Logger.log("handleManagerUnsureReplies error: " + murErr);
  }

  // Search unread + threads manually flagged for reprocessing (label:SarahNeedsReview).
  // If you already read an email in Gmail before the trigger fires, add
  // label SarahNeedsReview to it and run checkLeads again.
  var threads = GmailApp.search(
    "(is:unread OR label:SarahNeedsReview) -label:" + CONFIG.LABEL_PROCESSED,
    0, 25
  );
  var reprocessLabel = GmailApp.getUserLabelByName("SarahNeedsReview");

  Logger.log("THREADS FOUND: " + threads.length);
  if (threads.length === 0) return;

  threads.forEach(function(thread) {
    if (reprocessLabel) thread.removeLabel(reprocessLabel);

    var messages = thread.getMessages();
    var activeMsg = messages[messages.length - 1];
    var subject = activeMsg.getSubject() || "";
    var from = activeMsg.getFrom() || "";
    var to = activeMsg.getTo() || "";
    var activeBody = activeMsg.getPlainBody() || "";
    var threadId = thread.getId();
    var fromEmail = extractEmail(from);

    Logger.log("--- THREAD: " + subject + " | from=" + from + " | msgs=" + messages.length);

    // ---- Partner-resale decision reply check (12_Partner_Reselling.js) ----
    // If this thread is a "pending_decision" resale escalation and the last
    // message is from pepijn, handle the YES/NO decision here and stop —
    // before any of the normal forwarder/classification logic runs.
    if (isInternalEmail(fromEmail) && fromEmail !== CONFIG.FROM_EMAIL) {
      var resaleHandled = false;
      try {
        resaleHandled = handlePartnerResaleDecisionReply(thread, activeMsg, fromEmail);
      } catch (rse) {
        Logger.log("handlePartnerResaleDecisionReply error: " + rse);
      }
      if (resaleHandled) {
        thread.addLabel(processedLabel);
        thread.markRead();
        return;
      }
    }

    // If the last message is from Sarah (she already replied), look backwards for
    // the most recent external lead message. This handles SarahNeedsReview
    // re-runs and cases where a fallback reply was sent instead of a real one.
    if (fromEmail === CONFIG.FROM_EMAIL) {
      var foundLeadMsg = false;
      for (var mi = messages.length - 2; mi >= 0; mi--) {
        var miEmail = extractEmail(messages[mi].getFrom() || "");
        if (miEmail !== CONFIG.FROM_EMAIL && !isInternalEmail(miEmail)) {
          activeMsg = messages[mi];
          from = messages[mi].getFrom() || "";
          fromEmail = miEmail;
          activeBody = messages[mi].getPlainBody() || "";
          Logger.log("Last msg was Sarah — using prior lead message from: " + from);
          foundLeadMsg = true;
          break;
        }
      }
      if (!foundLeadMsg) {
        logAction(from, subject, "skipped", "sarah_last_sender", "", "",
          fromEmail, "Skipped: Sarah is the last sender, no prior external message found.");
        thread.addLabel(processedLabel);
        thread.markRead();
        return;
      }
    }

    if (isBounceEmail(subject, activeBody, from)) {
      handleBounceEmail(thread, subject, activeBody, from);
      sessionLog.push("Bounce flagged to manager: " + subject);
      thread.addLabel(processedLabel);
      return;
    }

    if (isCalendlyConfirmation(subject, from, activeBody)) {
      handleCalendlyConfirmation(thread, subject, activeBody, from);
      sessionLog.push("Calendly confirmation logged: " + subject);
      thread.addLabel(processedLabel);
      return;
    }

    if (isIntrolynkNotification(subject, activeBody, from)) {
      handleIntrolynkNotification(thread, subject, activeBody, from);
      sessionLog.push("IntroLynk notification handled: " + subject);
      thread.addLabel(processedLabel);
      return;
    }

    // ---- Determine the real external party --------------------------------
    // For known form forwarders (requests@, groupleads@) and internal team
    // members (pepijn@, eimee@), extract the real external sender from
    // the email body rather than using the forwarder's own address.
    var classifyFrom = from;
    var classifyEmail = fromEmail;
    var isForwardedByTeam = false;
    var forwardedByEmail = "";

    if (isKnownForwarder(fromEmail) || isInternalForwarder(fromEmail)) {
      Logger.log("Detected forward from: " + fromEmail);
      isForwardedByTeam = isInternalForwarder(fromEmail);
      forwardedByEmail = fromEmail;

      var realSender = analyzeEmailSender(subject, activeBody, from);
      if (realSender && realSender.replyTo && !isInternalEmail(realSender.replyTo)) {
        classifyEmail = realSender.replyTo;
        classifyFrom = realSender.replyTo;
        Logger.log("Extracted real sender: " + classifyEmail);
      } else {
        Logger.log("Could not extract external sender — will treat as internal coordination");
      }
    }

    // ---- Pre-classify: known client directory match -----------------------
    var possibleClient = findClientInDirectorySmart(classifyEmail, subject, activeBody);

    if (possibleClient) {
      Logger.log("PRE-CLASSIFY: matched known client — " + possibleClient.clientName);

      // Known clients always go through handleClientEmail (internal tracking + team notification).
      // We never send external scheduling emails to existing clients — that must come from the
      // account manager directly, not from Sarah's automation.
      try {
        handleClientEmail(thread, activeMsg, buildSarahContext("client", activeBody, instructions, knowledge));
        sessionLog.push("Known client email processed: " + subject);
        logAction(from, subject, "client", "pre_classify_client_match",
          possibleClient.clientName || "", "Matched Client Directory before Claude classification.",
          possibleClient.email || classifyEmail, "Known client match.");
      } catch(e) {
        Logger.log("ERROR handleClientEmail pre-classify: " + e);
        handleUnsureEmail(thread, subject, activeBody, from, "Known client match but handler failed: " + e);
        logAction(from, subject, "client", "error_escalated",
          possibleClient.clientName || "", "Handler failed after client match.",
          possibleClient.email || classifyEmail, String(e));
      }

      thread.addLabel(processedLabel);
      return;
    }

    // ---- Claude classification -------------------------------------------
    var classification = safeClassify(subject, activeBody, classifyFrom, instructions);
    Logger.log("CLASSIFIED: " + JSON.stringify(classification));

    // If the email-based fallback will override routing to handleLeadReply,
    // log the effective type as "lead" so the audit trail matches reality.
    var effectiveType = classification.type;
    if (!hasLeadRecord && !isKnownForwarder(classifyEmail) && !isInternalEmail(classifyEmail)) {
      if (findLeadSheetRowByEmail(classifyEmail)) effectiveType = "lead";
    }

    // If a team member forwarded this email, trust that it needs a response —
    // never silently discard it as spam or talent.
    if (isForwardedByTeam) {
      if (classification.type === "spam" || classification.type === "talent") {
        Logger.log("OVERRIDE: team-forwarded email re-classified from " + classification.type + " to lead");
        classification.type = "lead";
        classification.reason = "Team-forwarded — overriding " + classification.type + " classification.";
      }
    }

    if (classification.type === "spam") {
      thread.addLabel(getOrCreateLabel(CONFIG.LABEL_SPAM));
      thread.addLabel(processedLabel);
      thread.markRead();
      logAction(from, subject, "spam", "skipped", "", "Spam/system email skipped.", classifyEmail, classification.reason || "");
      return;
    }

    if (classification.type === "talent") {
      thread.addLabel(getOrCreateLabel(CONFIG.LABEL_TALENT));
      thread.addLabel(processedLabel);
      thread.markRead();
      logAction(from, subject, "talent", "labeled", "", "Talent/applicant email ignored.", classifyEmail, classification.reason || "");
      return;
    }

    var brand = detectBrand(subject + " " + activeBody + " " + to);
    var hasLeadRecord = findLeadSheetRowByThreadId(threadId) !== null;

    // Email-based fallback: for forwarded form leads, Sarah sends via sendEmail
    // (new thread), so the lead's reply arrives in a DIFFERENT thread than the
    // one stored in the Leads sheet. The classifier then sees a back-and-forth
    // conversation and often returns "client". Guard against that: if the
    // sender's email is already in the Leads sheet, it's a lead reply regardless
    // of what the classifier returned.
    if (!hasLeadRecord && !isKnownForwarder(classifyEmail) && !isInternalEmail(classifyEmail)) {
      if (findLeadSheetRowByEmail(classifyEmail)) {
        Logger.log("LEAD MATCH BY EMAIL: " + classifyEmail + " — routing as lead reply (classifier said: " + classification.type + ")");
        hasLeadRecord = true;
      }
    }

    logAction(from, subject, effectiveType, "pending", "", "", classifyEmail, classification.reason || "");

    try {
      if (messages.length > 1 && hasLeadRecord) {
        // Existing lead replied to a previous Sarah message.
        handleLeadReply(thread, buildSarahContext("lead", activeBody, instructions, knowledge));
        sessionLog.push("Known lead reply handled: " + subject);

      } else if (classification.type === "lead") {
        // ---- Credibility check (06_Claude_Classification.js) --------------
        // Before a new lead enters either the partner-resale route or normal
        // outreach, critically read it for scam signals (mismatched domain,
        // big-budget partnership language, etc). If not credible, escalate
        // to managers and stop — do not contact the lead or offer it for resale.
        var credibility = { credible: true };
        // Recruitshore 'hire' submissions are inherently brand form-forwarded
        // leads — the FROM is info@recruitshore.com and the prospect's work
        // email often doesn't match that domain. Running the credibility scam
        // check on them causes false 'domain mismatch' escalations. Skip it.
        var isRecruitshoreHire = (brand === "Recruitshore") &&
          /hire|looking to hire|we need|we are looking for|want to hire/i.test(subject + " " + activeBody);
        if (isRecruitshoreHire) {
          Logger.log("Skipping credibility check — Recruitshore hire lead: " + subject);
        } else {
          try {
            credibility = checkLeadCredibility(subject, activeBody, from, classifyEmail, classification);
          } catch (credErr) {
            Logger.log("checkLeadCredibility error: " + credErr);
          }

          // ---- Spam defense (14_Spam_Defense.js) ----
          // AI-generated and phishing spam floods the contact forms. Check the
          // lead's email domain age (newly registered = classic fake-lead signal)
          // and the age of any link domains in the message. If suspicious,
          // escalate to the manager and stop — Sarah never contacts the lead.
          if (credibility.credible) {
            var spamScreen = screenLeadForSpam(classifyEmail, activeBody);
            if (spamScreen.suspicious) {
              credibility = { credible: false, reason: spamScreen.reasons.join("; ") };
            }
          }
        }
        if (!credibility.credible) {
          // Always create a HubSpot deal even when escalating — the lead
          // still exists in the pipeline and may be handled manually.
          try {
            var flaggedDealId = createHubspotDeal({
              name: classification.name || "",
              company: classification.company || "",
              service: classification.service_interest || "",
              email: classifyEmail,
              brand: brand
            });
            if (flaggedDealId) {
              Logger.log("HubSpot deal created for flagged lead: " + flaggedDealId + " (" + classifyEmail + ")");
            }
          } catch (hsErr) {
            Logger.log("HubSpot deal creation error for flagged lead " + classifyEmail + ": " + hsErr);
          }

          handleUnsureEmail(thread, subject, activeBody, from,
            "Lead credibility concern: " + (credibility.reason || "flagged by credibility check"));
          sessionLog.push("Lead flagged for credibility concern: " + subject);
          logAction(from, subject, "lead", "credibility_flagged", "",
            "Lead flagged for manager review before outreach. HubSpot deal created.", classifyEmail, credibility.reason || "");
          thread.addLabel(processedLabel);
          return;
        }

        // ---- Partner resale check (12_Partner_Reselling.js) ----------------
        // Before Sarah reaches out to a brand-new lead, check whether it
        // qualifies to be resold to a partner (Mach Media, Whyfive, etc).
        // If it qualifies, Sarah parks the lead and emails pepijn for a
        // decision instead of contacting the lead herself.
        var resaleStarted = false;
        try {
          resaleStarted = maybeStartPartnerResale(
            thread, activeMsg, classification, brand,
            isForwardedByTeam ? forwardedByEmail : null
          );
        } catch (rsErr) {
          Logger.log("maybeStartPartnerResale error: " + rsErr);
        }

        if (resaleStarted) {
          sessionLog.push("New lead parked for partner-resale decision: " + subject);
        } else {
          handleNewLead(
            thread, activeMsg, classification, brand,
            buildSarahContext("lead", activeBody, instructions, knowledge),
            isForwardedByTeam ? forwardedByEmail : null
          );
          sessionLog.push("New lead replied to: " + subject);
        }

      } else if (classification.type === "client") {
        // Team-forwarded emails classified as "client" but with scheduling intent
        // (e.g. someone forwards an external contact asking to set up a call) get
        // a direct reply with calendar slots. All other client emails go to
        // internal tracking only — Sarah never sends external emails to clients.
        if (isForwardedByTeam && looksLikeSchedulingRequest(activeBody)) {
          handleSchedulingForward(thread, activeMsg, classification, brand, classifyEmail,
            buildSarahContext("lead", activeBody, instructions, knowledge),
            forwardedByEmail);
          sessionLog.push("Team-forwarded scheduling email replied to: " + subject);
        } else {
          handleClientEmail(thread, activeMsg, buildSarahContext("client", activeBody, instructions, knowledge));
          sessionLog.push("Client/PM email processed: " + subject);
        }

      } else {
        handleUnsureEmail(thread, subject, activeBody, from, "Classification unsure");
        sessionLog.push("Unsure email escalated: " + subject);
        logAction(from, subject, "unsure", "manager_alerted", "",
          "Classification unsure. Escalated to manager.", classifyEmail, classification.reason || "");
      }
    } catch(e) {
      Logger.log("ERROR in handler: " + e);
      handleUnsureEmail(thread, subject, activeBody, from, "Script error: " + e);
      sessionLog.push("Error escalated: " + subject + " | " + e);
      logAction(from, subject, classification.type || "unknown", "error_escalated",
        "", "Script error during handler.", classifyEmail, String(e));
    }

    thread.addLabel(processedLabel);
  });

  maybeLearnFromSession(sessionLog, buildSarahContext("learning", sessionLog.join("\n"), instructions, knowledge));

  Logger.log("=== checkLeads END ===");
}

// Handles team-forwarded emails where Sarah needs to reply to an external
// party with calendar slots (scheduling coordination, re-engagement, etc.).
// Sarah replies to the external contact and BCCs the team member who forwarded.
function handleSchedulingForward(thread, msg, classification, brand, externalEmail, memory, forwardedByEmail) {
  var subject = msg.getSubject() || "";
  var body = msg.getPlainBody() || "";

  var senderInfo = analyzeEmailSender(subject, body, msg.getFrom() || "");
  var leadEmail = (senderInfo && senderInfo.replyTo && !isInternalEmail(senderInfo.replyTo))
    ? senderInfo.replyTo
    : externalEmail;
  var leadName = (senderInfo && senderInfo.name) || classification.name || "";

  if (!leadEmail) {
    handleUnsureEmail(thread, subject, body, msg.getFrom() || "",
      "Team forward: could not determine external email to reply to");
    return;
  }

  var tzRegion = detectTimezoneRegion(body + " " + leadEmail);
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

  sendEmail({ to: leadEmail, subject: drafted.subject, body: drafted.body, bcc: bccList.join(",") });

  thread.addLabel(getOrCreateLabel(CONFIG.LABEL_LEAD));
  thread.markRead();

  logAction(msg.getFrom() || "", subject, "lead", "scheduling_forward_replied",
    "", leadEmail, "Replied to external contact from team-forwarded email. BCC: " + bccList.join(", "));
  updateMemoryBrief("FORWARD",
    "Team-forwarded email handled for " + leadEmail + " (forwarded by " + forwardedByEmail + ")");
}

function isKnownForwarder(email) {
  var needle = (email || "").toLowerCase().trim();
  if (!needle) return false;
  // Exact match against the explicit forwarder list
  if (CONFIG.FORWARDERS.some(function(f) {
    return String(f || "").toLowerCase().trim() === needle;
  })) return true;
  // Also match by domain: any email FROM a brand domain is a contact-form
  // forwarder (info@axpira.eu, info@kobelphi.com, etc.), not the real prospect.
  var atIdx = needle.lastIndexOf("@");
  if (atIdx !== -1) {
    var domain = needle.substring(atIdx + 1);
    return (CONFIG.BRAND_DOMAINS || []).some(function(d) {
      return String(d || "").toLowerCase().trim() === domain;
    });
  }
  return false;
}

function isInternalForwarder(email) {
  var needle = (email || "").toLowerCase().trim();
  if (!needle) return false;
  return (CONFIG.INTERNAL_TEAM || []).some(function(f) {
    return String(f || "").toLowerCase().trim() === needle;
  });
}

// ---- Debug: shows exactly what checkLeads sees and would do, without
// sending any emails or changing any data. Run from the editor and check
// the Execution Log / Logger output.
function debugCheckLeads() {
  Logger.log("=== debugCheckLeads START ===");

  var threads = GmailApp.search(
    "(is:unread OR label:SarahNeedsReview) -label:" + CONFIG.LABEL_PROCESSED,
    0, 25
  );
  Logger.log("Threads found: " + threads.length);

  threads.forEach(function(thread) {
    var messages = thread.getMessages();
    var activeMsg = messages[messages.length - 1];
    var subject = activeMsg.getSubject() || "";
    var from = activeMsg.getFrom() || "";
    var activeBody = activeMsg.getPlainBody() || "";
    var fromEmail = extractEmail(from);

    Logger.log("THREAD: " + subject);
    Logger.log("  from=" + from + " | msgs=" + messages.length + " | unread=" + thread.isUnread());

    if (fromEmail === CONFIG.FROM_EMAIL) {
      Logger.log("  ACTION: skip (Sarah's own sent email)");
      return;
    }

    if (isBounceEmail(subject, activeBody, from)) {
      Logger.log("  ACTION: handle as bounce");
      return;
    }

    if (isCalendlyConfirmation(subject, from, activeBody)) {
      Logger.log("  ACTION: log Calendly confirmation");
      return;
    }

    var isForwarder = isKnownForwarder(fromEmail);
    var isTeamFwd = isInternalForwarder(fromEmail);
    Logger.log("  isKnownForwarder=" + isForwarder + " | isInternalForwarder=" + isTeamFwd);

    var classifyFrom = from;
    var classifyEmail = fromEmail;

    if (isForwarder || isTeamFwd) {
      var realSender = analyzeEmailSender(subject, activeBody, from);
      Logger.log("  Real sender: " + JSON.stringify(realSender));
      if (realSender && realSender.replyTo && !isInternalEmail(realSender.replyTo)) {
        classifyFrom = realSender.replyTo;
        classifyEmail = realSender.replyTo;
      }
    }

    var possibleClient = findClientInDirectorySmart(classifyEmail, subject, activeBody);
    if (possibleClient) {
      var schedFlag = isTeamFwd && looksLikeSchedulingRequest(activeBody);
      Logger.log("  Client directory match: " + possibleClient.clientName +
        " | ACTION: " + (schedFlag ? "handleSchedulingForward" : "handleClientEmail"));
      return;
    }

    var classification = safeClassify(subject, activeBody, classifyFrom, "");
    var finalType = classification.type;

    if (isTeamFwd && (finalType === "spam" || finalType === "talent")) {
      Logger.log("  OVERRIDE: team-forward, reclassifying " + finalType + " -> lead");
      finalType = "lead";
    }

    Logger.log("  Classification: " + finalType + " | reason: " + (classification.reason || ""));

    var hasLeadRecord = findLeadSheetRowByThreadId(thread.getId()) !== null;
    if (!hasLeadRecord && !isKnownForwarder(classifyEmail) && !isInternalForwarder(classifyEmail)) {
      if (findLeadSheetRowByEmail(classifyEmail)) hasLeadRecord = true;
    }

    if (finalType === "spam")   Logger.log("  ACTION: label as spam, skip");
    else if (finalType === "talent") Logger.log("  ACTION: label as talent, skip");
    else if (messages.length > 1 && hasLeadRecord) Logger.log("  ACTION: handleLeadReply");
    else if (finalType === "lead")   Logger.log("  ACTION: maybeStartPartnerResale -> handleNewLead if not parked");
    else if (finalType === "client" && isTeamFwd) Logger.log("  ACTION: handleSchedulingForward -> reply with slots");
    else if (finalType === "client") Logger.log("  ACTION: handleClientEmail -> internal tracking only");
    else Logger.log("  ACTION: handleUnsureEmail -> forward to manager");
  });

  Logger.log("=== debugCheckLeads END ===");
}

function processFollowUps() {
  Logger.log("=== processFollowUps START ===");
  ensureAllSheets();

  var sheet = getSheet("Leads");
  if (!sheet) { Logger.log("processFollowUps: no Leads sheet found"); return; }

  var rows = sheet.getDataRange().getValues();
  var map = headerMap(rows[0]);
  var now = new Date().getTime();
  var thresholds = [CONFIG.FOLLOW_UP_1_HOURS, CONFIG.FOLLOW_UP_2_HOURS, CONFIG.FOLLOW_UP_3_HOURS];

  for (var i = 1; i < rows.length; i++) {
    // Only rows still waiting for a reply.
    var status = (val(rows[i], map, "Status") || "").toLowerCase();
    if (status !== "contacted") continue;
    var followUpCount = parseInt(val(rows[i], map, "FollowUpCount") || "0", 10) || 0;
    if (followUpCount >= 3) continue;

    var sentAt = val(rows[i], map, "FollowUpSentAt") || "";
    if (!sentAt) continue;
    var sentAtMs = new Date(sentAt).getTime();
    if (isNaN(sentAtMs)) continue;

    var hoursSince = (now - sentAtMs) / 3600000;
    if (hoursSince < thresholds[followUpCount]) continue;

    var leadEmail = val(rows[i], map, "Email") || "";
    if (!leadEmail) continue;

    var leadName = val(rows[i], map, "Name") || "";
    var subject  = val(rows[i], map, "SourceSubject") || "";
    var service  = val(rows[i], map, "Service") || "";
    var brand    = val(rows[i], map, "Brand") || DEFAULT_BRAND;
    var dealId   = val(rows[i], map, "HubSpotDealId") || "";
    var storedTz = val(rows[i], map, "TzRegion") || "";
    var num      = followUpCount + 1;

    var body = generateFollowUp(
      { leadEmail: leadEmail, leadName: leadName, subject: subject, service: service, brand: brand, followUpCount: followUpCount, tzRegion: storedTz },
      num
    );

    // Quote Sarah's last sent email so the lead sees the full history below the follow-up.
    var quotedContext = "";
    try {
      var sentSearch = GmailApp.search('in:sent to:' + leadEmail + ' subject:"' + (subject || "").replace(/"/g, '') + '"', 0, 1);
      if (sentSearch.length > 0) {
        var sentMsgs = sentSearch[0].getMessages();
        if (sentMsgs.length > 0) {
          var prevMsg = sentMsgs[sentMsgs.length - 1];
          var prevDate = "";
          try { prevDate = Utilities.formatDate(prevMsg.getDate(), CONFIG.CALENDAR_TZ, "EEE, d MMM yyyy 'at' HH:mm"); } catch(de) {}
          quotedContext =
            "\n\n---\nOn " + prevDate + ", " + CONFIG.FROM_NAME + " wrote:\n" +
            (prevMsg.getPlainBody() || "").substring(0, 1500)
              .split("\n").map(function(l) { return "> " + l; }).join("\n");
        }
      }
    } catch(qe) {
      Logger.log("Follow-up: could not retrieve sent email for context (" + leadEmail + "): " + qe);
    }

    sendEmail({
      to: leadEmail,
      subject: subjectWithRe(subject),
      body: body + quotedContext,
      bcc: CONFIG.MANAGER
    });

    logAction(leadEmail, subject, "lead", "followup_" + num,
      "", "Follow-up sent.", leadEmail, "Lead had not replied after follow-up threshold.");

    // HubSpot: move to Followup stage on the first follow-up only.
    if (num === 1 && dealId) {
      moveHubspotDealStage(dealId, CONFIG.HUBSPOT_STAGE_FOLLOWUP);
    }

    // Update the row directly (we already have the sheet reference).
    setByHeader(sheet, i + 1, map, "FollowUpCount",  String(num));
    setByHeader(sheet, i + 1, map, "FollowUpSentAt", isoNow());
    setByHeader(sheet, i + 1, map, "LastContact",    isoNow());

    if (num >= 3) {
      setByHeader(sheet, i + 1, map, "Status", "no-reply-3-followups");
      setByHeader(sheet, i + 1, map, "Notes",  "Closed after 3 follow-ups with no reply.");
    }
  }

  // Check leads that replied once but then went silent — notify Pepijn so
  // the conversation doesn't fall through the cracks. Only fires once per lead.
  var notifiedProp = PropertiesService.getScriptProperties();
  for (var j = 1; j < rows.length; j++) {
    var rStatus = (val(rows[j], map, "Status") || "").toLowerCase();
    if (rStatus !== "replied") continue;

    var rLastContact = val(rows[j], map, "LastContact") || "";
    if (!rLastContact) continue;
    var rLastMs = new Date(rLastContact).getTime();
    if (isNaN(rLastMs)) continue;

    var rHoursSince = (now - rLastMs) / 3600000;
    if (rHoursSince < 72) continue; // only after 3 days of silence

    var rEmail = val(rows[j], map, "Email") || "";
    if (!rEmail) continue;
    var rName = val(rows[j], map, "Name") || "";
    var rSubject = val(rows[j], map, "SourceSubject") || "";

    var notifKey = "cold_reply_notified_" + rEmail.toLowerCase();
    if (notifiedProp.getProperty(notifKey)) continue; // only notify once

    try {
      sendEmail({
        to: CONFIG.ESCALATION_TO,
        cc: CONFIG.ESCALATION_CC,
        subject: "Lead replied then went silent: " + rName,
        body: "Hi,\n\nThis lead replied once " + Math.round(rHoursSince / 24) + " days ago but hasn't responded since. " +
              "You may want to follow up personally.\n\n" +
              "Lead: " + rName + " <" + rEmail + ">\nSubject: " + rSubject + "\n\nSarah"
      });
      notifiedProp.setProperty(notifKey, String(now));
      logAction(rEmail, rSubject, "lead", "cold_reply_notified", rName, rEmail,
        "Lead replied then went silent for " + Math.round(rHoursSince / 24) + " days. Notified manager.");
    } catch(notifErr) {
      Logger.log("Cold reply notification error: " + notifErr);
    }
  }

  Logger.log("=== processFollowUps END ===");
}