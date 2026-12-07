"use strict";

const crypto = require("node:crypto");
const { exactMemberPortalBaseUrl } = require("./gymmaster-public-widgets");

const PROSPECT_CALLBACK_FLAG = "UGF_GYMMASTER_PROSPECT_CALLBACK_ENABLED";
const FREE_WEEK_REQUIRE_DETAILS_FLAG = "UGF_FREE_WEEK_REQUIRE_DETAILS";
const PROSPECT_PATH = "/portal/api/v1/prospect/create";
const MEMBER_EXISTS_PATH = "/portal/api/v2/member/exists";
const COMMUNICATION_PREFERENCE_PATH = "/portal/api/v2/member/communication/preference";
const DEFAULT_TIMEOUT_MILLISECONDS = 5000;
const SMS_CHECKBOX_WORDING_VERSION = "homepage-sms-consent-2026-10-08-v1";
const STAFF_SUPPORT_EMAIL = "staff@ugf.club";
const SALES_INQUIRY_TYPES = new Set(["callback", "free_week_trial", "price_match"]);
const SUPPORT_INQUIRY_TYPES = new Set(["account_help", "access_help", "membership_help", "facility_issue"]);

function enabled(value) {
  return value === "true";
}

function normalizeName(value) {
  if (typeof value !== "string") return null;
  const name = value.trim().replace(/\s+/g, " ");
  if (!name || name.length > 80 || !/^[\p{L}\p{M}][\p{L}\p{M}'’ -]*$/u.test(name)) return null;
  return name;
}

function normalizeEmail(value) {
  if (typeof value !== "string") return null;
  const email = value.trim().toLocaleLowerCase("en-US");
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return email;
}

function normalizePhone(value) {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  const digits = raw.replace(/\D/g, "");
  if (digits.length < 10 || digits.length > 15) return null;
  return raw.startsWith("+") ? `+${digits}` : digits;
}

function normalizeLocation(value) {
  return value === "black_hawk" || value === "rapid_valley" ? value : null;
}

function normalizeInquiryType(value) {
  if (value === undefined) return "callback";
  return SALES_INQUIRY_TYPES.has(value) || SUPPORT_INQUIRY_TYPES.has(value) ? value : null;
}

const FREE_WEEK_DETAIL_KEYS = Object.freeze(["startDay", "dateOfBirth", "addressStreet", "addressCity", "addressState", "addressZip"]);
const FREE_WEEK_TIME_ZONE = "America/Denver";
const MINIMUM_PRIMARY_AGE_YEARS = 18;
const MAXIMUM_START_DAY_LEAD_DAYS = 90;
const FREE_WEEK_DETAILS_ERROR = "Enter a preferred start day (today or later), your date of birth, and your home street address, city and ZIP code.";
const FREE_WEEK_UNDER_AGE_ERROR = "A free-week trial is for members 18 or older. Members ages 14\u201317 can be added to an adult's membership; please contact UGF staff.";

function denverToday(now) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: FREE_WEEK_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const pick = (type) => parts.find((part) => part.type === type).value;
  return `${pick("year")}-${pick("month")}-${pick("day")}`;
}

function parseIsoDate(value) {
  if (typeof value !== "string") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return Object.freeze({ iso: value, year, month, day, time: date.getTime() });
}

function normalizeStreet(value) {
  if (typeof value !== "string") return null;
  const street = value.trim().replace(/\s+/g, " ");
  return street.length >= 3 && street.length <= 120 && /^[\p{L}\p{N}\p{M}][\p{L}\p{N}\p{M} .,#'\u2019\/-]*$/u.test(street) ? street : null;
}

function normalizeCity(value) {
  if (typeof value !== "string") return null;
  const city = value.trim().replace(/\s+/g, " ");
  return city.length >= 2 && city.length <= 60 && /^[\p{L}\p{M}][\p{L}\p{M} .'\u2019-]*$/u.test(city) ? city : null;
}

function normalizeState(value) {
  if (value === undefined) return "";
  if (typeof value !== "string") return null;
  const state = value.trim().toUpperCase();
  if (state === "") return "";
  return /^[A-Z]{2}$/.test(state) ? state : null;
}

function normalizeZip(value) {
  if (typeof value !== "string") return null;
  const zip = value.trim();
  return /^\d{5}(-\d{4})?$/.test(zip) ? zip : null;
}

// Returns { details } (possibly empty) or { error }. Details are accepted only for free_week_trial.
function parseFreeWeekDetails(body, inquiryType, options = {}) {
  const supplied = FREE_WEEK_DETAIL_KEYS.filter((key) => body[key] !== undefined && body[key] !== "");
  if (inquiryType !== "free_week_trial") {
    return supplied.length ? { error: FREE_WEEK_DETAILS_ERROR } : { details: null };
  }
  const requireDetails = options.requireFreeWeekDetails === true;
  const required = ["startDay", "dateOfBirth", "addressStreet", "addressCity", "addressZip"];
  if (!requireDetails && supplied.length === 0) return { details: null };
  if (required.some((key) => body[key] === undefined || body[key] === "")) return { error: FREE_WEEK_DETAILS_ERROR };
  const now = options.now instanceof Date ? options.now : new Date();
  const today = parseIsoDate(denverToday(now));
  const startDay = parseIsoDate(body.startDay);
  const dateOfBirth = parseIsoDate(body.dateOfBirth);
  if (!startDay || !dateOfBirth || startDay.time < today.time
    || startDay.time > today.time + MAXIMUM_START_DAY_LEAD_DAYS * 86400000) return { error: FREE_WEEK_DETAILS_ERROR };
  if (dateOfBirth.year < 1900 || dateOfBirth.time > today.time) return { error: FREE_WEEK_DETAILS_ERROR };
  let cutoff = Date.UTC(today.year - MINIMUM_PRIMARY_AGE_YEARS, today.month - 1, today.day);
  if (new Date(cutoff).getUTCMonth() !== today.month - 1) cutoff -= 86400000; // Feb 29 today: the 18th birthday of a Mar 1 baby has not arrived yet
  if (dateOfBirth.time > cutoff) return { error: FREE_WEEK_UNDER_AGE_ERROR };
  const street = normalizeStreet(body.addressStreet);
  const city = normalizeCity(body.addressCity);
  const state = normalizeState(body.addressState);
  const zip = normalizeZip(body.addressZip);
  if (!street || !city || state === null || !zip) return { error: FREE_WEEK_DETAILS_ERROR };
  return {
    details: Object.freeze({
      startDay: startDay.iso,
      dateOfBirth: dateOfBirth.iso,
      address: Object.freeze({ street, city, state, zip }),
    }),
  };
}

function freeWeekDetailLines(details) {
  if (!details) return "";
  const address = details.address;
  const cityLine = `${address.city}${address.state ? `, ${address.state}` : ""} ${address.zip}`;
  return `\nPreferred start day: ${details.startDay}\nDate of birth: ${details.dateOfBirth}\nHome address: ${address.street}, ${cityLine}`;
}

function inquiryNote(value, audit, details) {
  let note;
  if (value === "free_week_trial") note = "Website free-week trial request (new members only). Contact information submitted with explicit consent.";
  else if (value === "price_match") note = "Website 24/7 gym price-matching inquiry. Contact information submitted with explicit consent.";
  else note = "Website callback request. Contact information submitted with explicit consent.";
  return `${note}${freeWeekDetailLines(details)}\nSMS consent: ${audit.smsConsent ? "yes" : "no"}, homepage form, ${audit.submittedAt}, IP ${audit.ipAddress}, checkbox wording version ${SMS_CHECKBOX_WORDING_VERSION}.`;
}

function inquiryLabel(value) {
  return Object.freeze({
    callback: "General callback",
    free_week_trial: "Free-week trial",
    price_match: "Price matching",
    account_help: "Login or account help",
    access_help: "Gym access help",
    membership_help: "Membership help",
    facility_issue: "Facility issue",
  })[value];
}

function normalizeSubmissionResult(body, options = {}) {
  const invalid = Object.freeze({ error: "Enter a valid name, email, phone number, location, and consent." });
  if (!body || typeof body !== "object" || Array.isArray(body)) return invalid;
  const allowed = new Set(["firstName", "lastName", "email", "phone", "location", "inquiryType", "consent", "smsConsent", "website", ...FREE_WEEK_DETAIL_KEYS]);
  if (Object.keys(body).some((key) => !allowed.has(key)) || body.consent !== true
    || (body.website !== undefined && body.website !== "")) return invalid;
  const submission = {
    firstName: normalizeName(body.firstName),
    lastName: normalizeName(body.lastName),
    email: normalizeEmail(body.email),
    phone: normalizePhone(body.phone),
    location: normalizeLocation(body.location),
    inquiryType: normalizeInquiryType(body.inquiryType),
    smsConsent: body.smsConsent === true,
  };
  if (Object.entries(submission).some(([key, value]) => key !== "smsConsent" && !value)) return invalid;
  const parsed = parseFreeWeekDetails(body, submission.inquiryType, options);
  if (parsed.error) return Object.freeze({ error: parsed.error });
  return Object.freeze({ submission: Object.freeze(parsed.details ? { ...submission, freeWeekDetails: parsed.details } : submission) });
}

function normalizeSubmission(body, options = {}) {
  const result = normalizeSubmissionResult(body, options);
  return result.submission || null;
}

function normalizeIpAddress(value) {
  if (typeof value !== "string") return "unavailable";
  const ipAddress = value.trim();
  return ipAddress && ipAddress.length <= 64 && /^[0-9a-f:.]+$/i.test(ipAddress) ? ipAddress : "unavailable";
}

function multipartBody(fields) {
  const boundary = `----------------UGF${crypto.randomBytes(12).toString("hex")}`;
  const chunks = [];
  for (const [name, value] of Object.entries(fields)) {
    chunks.push(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
  }
  chunks.push(`--${boundary}--\r\n`);
  return Object.freeze({ boundary, body: Buffer.from(chunks.join(""), "utf8") });
}

function createGymMasterProspectClient(options = {}) {
  const baseUrl = exactMemberPortalBaseUrl(options.baseUrl);
  const apiKey = options.apiKey;
  const companyIds = options.companyIds;
  const fetchImpl = options.fetchImpl;
  const logger = options.logger && typeof options.logger.warn === "function" ? options.logger : console;
  const timeoutMilliseconds = Number.isInteger(options.timeoutMilliseconds) && options.timeoutMilliseconds > 0
    ? options.timeoutMilliseconds : DEFAULT_TIMEOUT_MILLISECONDS;
  if (!baseUrl || typeof apiKey !== "string" || apiKey.length < 8
    || !companyIds || !Number.isInteger(companyIds.black_hawk) || companyIds.black_hawk < 1
    || !Number.isInteger(companyIds.rapid_valley) || companyIds.rapid_valley < 1
    || companyIds.black_hawk === companyIds.rapid_valley || typeof fetchImpl !== "function") {
    throw new Error("GymMaster prospect client configuration is invalid");
  }

  async function requestJson(pathname, requestOptions) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMilliseconds);
    try {
      const response = await fetchImpl(requestOptions.url, { ...requestOptions.options, redirect: "error", signal: controller.signal });
      if (!response || response.status !== 200 || typeof response.json !== "function") throw new Error("unavailable");
      const payload = await response.json();
      if (!payload || typeof payload !== "object" || payload.error) throw new Error("unavailable");
      return payload;
    } catch (_) {
      throw new Error(`GymMaster ${pathname} is unavailable`);
    } finally {
      clearTimeout(timeout);
    }
  }

  async function postMultipart(pathname, fields) {
    const url = new URL(baseUrl); url.pathname = pathname; url.search = "";
    const multipart = multipartBody(fields);
    return requestJson(pathname, {
      url: url.toString(),
      options: {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": `multipart/form-data; boundary=${multipart.boundary}`,
          "X-GM-API-KEY": apiKey,
        },
        body: multipart.body,
      },
    });
  }

  async function postForm(pathname, fields) {
    const url = new URL(baseUrl); url.pathname = pathname; url.search = "";
    const body = new URLSearchParams();
    for (const [name, value] of Object.entries(fields)) body.set(name, String(value));
    return requestJson(pathname, {
      url: url.toString(),
      options: {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      },
    });
  }

  async function get(pathname, parameters) {
    const url = new URL(baseUrl); url.pathname = pathname; url.search = "";
    for (const [name, value] of Object.entries(parameters)) url.searchParams.set(name, String(value));
    return requestJson(pathname, {
      url: url.toString(),
      options: { method: "GET", headers: { Accept: "application/json", "X-GM-API-KEY": apiKey } },
    });
  }

  return Object.freeze({
    async classify(submission) {
      try {
        const emailCheck = await get(MEMBER_EXISTS_PATH, { email: submission.email });
        if (emailCheck.result && typeof emailCheck.result === "object"
          && Number.isInteger(emailCheck.result.id) && emailCheck.result.id > 0) return "existing_member";
        if (typeof emailCheck.result !== "string") return "unknown";
        return "new_contact";
      } catch (_) {
        return "unknown";
      }
    },
    async create(submission, audit) {
      const details = submission.freeWeekDetails;
      const result = await postMultipart(PROSPECT_PATH, {
        firstname: submission.firstName,
        surname: submission.lastName,
        email: submission.email,
        companyid: String(companyIds[submission.location]),
        phonecell: submission.phone,
        ...(details ? {
          dob: details.dateOfBirth,
          addressstreet: details.address.street,
          addresscity: details.address.city,
          addressareacode: details.address.zip,
        } : {}),
        notes: inquiryNote(submission.inquiryType, audit, details),
      });
      if (!Number.isInteger(result.memberid) || result.memberid < 1 || typeof result.token !== "string" || result.token.length < 8) {
        throw new Error("GymMaster prospect creation is unavailable");
      }
      const smsEnabled = submission.smsConsent === true;
      try {
        await postForm(COMMUNICATION_PREFERENCE_PATH, {
          api_key: apiKey,
          token: result.token,
          sms_general: smsEnabled,
          sms_booking: false,
          sms_membership: smsEnabled,
          sms_account: smsEnabled,
          sms_marketing: false,
        });
      } catch (_) {
        logger.warn("GymMaster communication preference update failed after prospect creation");
      }
    },
  });
}

function createStaffSupportClient(options = {}) {
  let endpoint;
  try {
    endpoint = new URL(options.endpoint);
  } catch (_) {
    throw new Error("Staff support endpoint is invalid");
  }
  const secret = options.secret;
  const fetchImpl = options.fetchImpl;
  const timeoutMilliseconds = Number.isInteger(options.timeoutMilliseconds) && options.timeoutMilliseconds > 0
    ? options.timeoutMilliseconds : DEFAULT_TIMEOUT_MILLISECONDS;
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.hash
    || endpoint.search || endpoint.pathname !== "/wp-json/ugf/v1/help-followup"
    || typeof secret !== "string" || secret.length < 32 || typeof fetchImpl !== "function") {
    throw new Error("Staff support endpoint is invalid");
  }
  return Object.freeze({
    async send(submission, classification) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), timeoutMilliseconds);
      try {
        const response = await fetchImpl(endpoint.toString(), {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            "X-UGF-Help-Secret": secret,
          },
          body: JSON.stringify({
            recipient: STAFF_SUPPORT_EMAIL,
            staffLabel: classification === "existing_member" ? "Existing member" : "Possible member",
            topic: inquiryLabel(submission.inquiryType),
            firstName: submission.firstName,
            lastName: submission.lastName,
            email: submission.email,
            phone: submission.phone,
            location: submission.location,
            smsConsent: submission.smsConsent,
            ...(submission.freeWeekDetails ? {
              startDay: submission.freeWeekDetails.startDay,
              dateOfBirth: submission.freeWeekDetails.dateOfBirth,
              addressStreet: submission.freeWeekDetails.address.street,
              addressCity: submission.freeWeekDetails.address.city,
              addressState: submission.freeWeekDetails.address.state,
              addressZip: submission.freeWeekDetails.address.zip,
            } : {}),
          }),
          redirect: "error",
          signal: controller.signal,
        });
        if (!response || response.status !== 200 || typeof response.json !== "function") throw new Error("unavailable");
        const result = await response.json();
        if (!result || result.ok !== true) throw new Error("unavailable");
      } catch (_) {
        throw new Error("Staff support delivery is unavailable");
      } finally {
        clearTimeout(timeout);
      }
    },
  });
}

function createProspectCallbackHandler(options = {}) {
  const client = options.client;
  const supportClient = options.supportClient;
  const requireFreeWeekDetails = options.requireFreeWeekDetails === true;
  if (!client || typeof client.classify !== "function" || typeof client.create !== "function"
    || !supportClient || typeof supportClient.send !== "function") throw new Error("Prospect callback requires provider clients");
  return async function submitProspectCallback(req, res) {
    const result = normalizeSubmissionResult(req && req.body, { requireFreeWeekDetails, now: typeof options.now === "function" ? options.now() : undefined });
    if (!result.submission) return res.status(400).json({ error: result.error });
    const submission = result.submission;
    try {
      const classification = await client.classify(submission);
      if (classification === "new_contact") {
        await client.create(submission, Object.freeze({
          smsConsent: submission.smsConsent,
          submittedAt: new Date().toISOString(),
          ipAddress: normalizeIpAddress(req && req.ip),
        }));
        if (SUPPORT_INQUIRY_TYPES.has(submission.inquiryType)) {
          await supportClient.send(submission, classification);
        }
      } else {
        await supportClient.send(submission, classification);
      }
      res.set("Cache-Control", "no-store");
      return res.status(201).json({
        ok: true,
        message: "Thanks. UGF staff will use the contact information you provided to follow up.",
      });
    } catch (_) {
      return res.status(503).json({ error: "Callback requests are temporarily unavailable. Please try again shortly." });
    }
  };
}

module.exports = {
  DEFAULT_TIMEOUT_MILLISECONDS,
  COMMUNICATION_PREFERENCE_PATH,
  MEMBER_EXISTS_PATH,
  FREE_WEEK_REQUIRE_DETAILS_FLAG,
  PROSPECT_CALLBACK_FLAG,
  PROSPECT_PATH,
  SMS_CHECKBOX_WORDING_VERSION,
  createGymMasterProspectClient,
  createProspectCallbackHandler,
  createStaffSupportClient,
  denverToday,
  enabled,
  multipartBody,
  normalizeEmail,
  normalizeInquiryType,
  normalizeLocation,
  normalizeName,
  normalizePhone,
  normalizeIpAddress,
  normalizeSubmission,
  normalizeSubmissionResult,
  parseFreeWeekDetails,
};
