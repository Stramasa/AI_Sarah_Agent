// ============================================================
// SPAM DEFENSE — domain age + phishing screening for inbound leads
//
// Contact forms are increasingly flooded with AI-generated and phishing
// spam. Before a new "lead" is contacted, this screen checks:
//   1. How old the lead's email domain is (RDAP, free, no API key).
//      Very young domains are a classic fake-lead signal.
//   2. Whether links in the message point to very young or unrelated
//      domains (phishing pattern).
// If suspicious, the lead is escalated to the manager and Sarah does
// NOT reply to it.
// ============================================================

var SPAM_DEFENSE = {
  // Domains registered more recently than this are considered "new".
  NEW_DOMAIN_DAYS: 90,
  // Max link domains to age-check per email (keeps runs fast).
  MAX_LINK_CHECKS: 3,
  // Free providers can't be age-checked meaningfully — skip them.
  FREE_PROVIDERS: ["gmail.com", "googlemail.com", "yahoo.com", "hotmail.com",
    "outlook.com", "live.com", "icloud.com", "aol.com", "protonmail.com",
    "proton.me", "gmx.com", "gmx.de", "mail.com", "yandex.com", "zoho.com",
    "msn.com", "me.com", "qq.com", "163.com", "126.com", "foxmail.com"]
};

// Returns the age of a domain in days, or null if it can't be determined.
// Uses RDAP (https://rdap.org) which is free and needs no API key.
// Results are cached for 6 hours to avoid hammering RDAP on repeat leads.
function getDomainAgeDays(domain) {
  if (!domain) return null;
  domain = domain.toLowerCase().trim();

  var cache = CacheService.getScriptCache();
  var cached = cache.get("domage_" + domain);
  if (cached) return cached === "unknown" ? null : parseInt(cached, 10);

  var ageDays = null;
  try {
    var resp = UrlFetchApp.fetch("https://rdap.org/domain/" + encodeURIComponent(domain), {
      muteHttpExceptions: true
    });
    if (resp.getResponseCode() === 200) {
      var json = JSON.parse(resp.getContentText());
      var events = json.events || [];
      for (var i = 0; i < events.length; i++) {
        if (events[i].eventAction === "registration" && events[i].eventDate) {
          var regDate = new Date(events[i].eventDate);
          if (!isNaN(regDate.getTime())) {
            ageDays = Math.floor((new Date().getTime() - regDate.getTime()) / 86400000);
          }
          break;
        }
      }
    }
  } catch (e) {
    Logger.log("getDomainAgeDays error for " + domain + ": " + e);
    return null; // RDAP unreachable — fail open, don't block the lead
  }

  cache.put("domage_" + domain, ageDays === null ? "unknown" : String(ageDays), 21600);
  return ageDays;
}

// Extracts the unique link domains from an email body, excluding the
// brand's own domains and common link shorteners/trackers that every
// legitimate email uses.
function extractLinkDomains_(body) {
  var domains = {};
  var matches = (body || "").match(/https?:\/\/[^\s<>")']+/gi) || [];
  for (var i = 0; i < matches.length && Object.keys(domains).length < 10; i++) {
    var m = matches[i].match(/^https?:\/\/([^\/:]+)/i);
    if (!m) continue;
    var host = m[1].toLowerCase().replace(/^www\./, "");
    // Keep the registrable domain (last two labels; .co.uk style handled roughly)
    var parts = host.split(".");
    var root = parts.length >= 3 && /^(co|com|org|gov|ac)\.uk$/.test(parts.slice(-2).join("."))
      ? parts.slice(-3).join(".") 
      : parts.slice(-2).join(".");
    if (root && !domains[root]) domains[root] = true;
  }
  return Object.keys(domains);
}

// Screens a new lead for AI-spam / phishing signals.
// Returns { suspicious: false } or { suspicious: true, reasons: ["...", "..."] }.
// Fail-open: any error means the lead passes through to the normal flow.
function screenLeadForSpam(leadEmail, body) {
  var result = { suspicious: false, reasons: [] };
  try {
    var atIdx = (leadEmail || "").lastIndexOf("@");
    if (atIdx === -1) return result;
    var domain = leadEmail.substring(atIdx + 1).toLowerCase().trim();

    if (SPAM_DEFENSE.FREE_PROVIDERS.indexOf(domain) !== -1) return result;

    // ---- Signal 1: the lead's own email domain is newly registered ----
    var ageDays = getDomainAgeDays(domain);
    if (ageDays !== null && ageDays < SPAM_DEFENSE.NEW_DOMAIN_DAYS) {
      result.suspicious = true;
      result.reasons.push(
        "Lead email domain " + domain + " was registered only " + ageDays +
        " days ago (newly registered domains are a common fake-lead/phishing signal)"
      );
    }

    // ---- Signal 2: links in the message point to newly registered domains ----
    var brandDomainSet = {};
    (CONFIG.BRAND_DOMAINS || []).forEach(function(d) { brandDomainSet[d.toLowerCase()] = true; });

    var linkDomains = extractLinkDomains_(body);
    var checked = 0;
    for (var i = 0; i < linkDomains.length && checked < SPAM_DEFENSE.MAX_LINK_CHECKS; i++) {
      var ld = linkDomains[i];
      if (brandDomainSet[ld] || SPAM_DEFENSE.FREE_PROVIDERS.indexOf(ld) !== -1) continue;
      if (ld === domain) continue;
      checked++;
      var linkAge = getDomainAgeDays(ld);
      if (linkAge !== null && linkAge < SPAM_DEFENSE.NEW_DOMAIN_DAYS) {
        result.suspicious = true;
        result.reasons.push(
          "Message links to " + ld + " which was registered only " + linkAge + " days ago (possible phishing link)"
        );
      }
    }

    if (result.suspicious) {
      Logger.log("SPAM DEFENSE: flagged " + leadEmail + " — " + result.reasons.join("; "));
    }
  } catch (e) {
    Logger.log("screenLeadForSpam error: " + e);
    return { suspicious: false, reasons: [] };
  }
  return result;
}
