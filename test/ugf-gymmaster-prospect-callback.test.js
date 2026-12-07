"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const express = require("express");
const { createProspectCallbackStartup } = require("../src/goals-coach/ugf-gymmaster-prospect-callback-startup");
const { composeProspectCallbackRoute } = require("../src/goals-coach/ugf-gymmaster-prospect-callback-route-composition");
const {
  createGymMasterProspectClient,
  createProspectCallbackHandler,
  normalizeSubmission,
} = require("../src/goals-coach/ugf-gymmaster-prospect-callback");
const { startApp } = require("./helpers/http-app");

const ORIGIN = "https://ultimategoalsfitness.com";
const API_KEY = "server-only-test-key";

function configuration(overrides = {}) {
  return {
    UGF_GYMMASTER_PROSPECT_CALLBACK_ENABLED: "true",
    UGF_GYMMASTER_PROSPECT_CALLBACK_ORIGIN: ORIGIN,
    UGF_GYMMASTER_PROSPECT_BLACK_HAWK_COMPANY_ID: "1",
    UGF_GYMMASTER_PROSPECT_RAPID_VALLEY_COMPANY_ID: "2",
    GYMMASTER_MEMBER_PORTAL_API_BASE_URL: "https://ugf.gymmasteronline.com/portal/api/v1/",
    GYMMASTER_MEMBER_PORTAL_API_KEY: API_KEY,
    UGF_HELP_SUPPORT_ENDPOINT: "https://ultimategoalsfitness.com/wp-json/ugf/v1/help-followup",
    UGF_HELP_SUPPORT_SECRET: "test-only-support-secret-at-least-32-characters",
    ...overrides,
  };
}

async function application(fetchImpl, environment = configuration()) {
  const startup = createProspectCallbackStartup({ environment, fetchImpl });
  const app = express(); app.set("trust proxy", 1); app.use(express.json({ limit: "2kb" }));
  const composition = composeProspectCallbackRoute(app, startup);
  return { app, composition, startup };
}

async function submit(url, body, origin = ORIGIN) {
  const response = await fetch(`${url}/public/help/prospect`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify(body),
  });
  return { response, body: await response.json() };
}

test("prospect callback is exact-flag disabled and fails closed without configuration", async (t) => {
  const disabled = await application(async () => { throw new Error("must not run"); }, configuration({
    UGF_GYMMASTER_PROSPECT_CALLBACK_ENABLED: "TRUE",
  }));
  assert.equal(disabled.startup.status, "disabled");
  assert.deepEqual(disabled.composition, { mounted: false, path: null });
  const running = await startApp(disabled.app); t.after(() => running.close());
  assert.equal((await fetch(`${running.url}/public/help/prospect`, { method: "POST" })).status, 404);
  for (const overrides of [
    { UGF_GYMMASTER_PROSPECT_CALLBACK_ORIGIN: "https://evil.example" },
    { UGF_GYMMASTER_PROSPECT_BLACK_HAWK_COMPANY_ID: "0" },
    { UGF_GYMMASTER_PROSPECT_RAPID_VALLEY_COMPANY_ID: "1" },
    { GYMMASTER_MEMBER_PORTAL_API_BASE_URL: "https://example.com/portal/api/v1/" },
    { GYMMASTER_MEMBER_PORTAL_API_KEY: "short" },
    { UGF_HELP_SUPPORT_ENDPOINT: "https://evil.example/wp-json/ugf/v1/help-followup" },
    { UGF_HELP_SUPPORT_SECRET: "short" },
  ]) {
    const startup = createProspectCallbackStartup({ environment: configuration(overrides), fetchImpl: async () => null });
    assert.equal(startup.status, "not_ready");
  }
});

test("submission validation accepts the approved sales and support topics", () => {
  assert.deepEqual(normalizeSubmission({
    firstName: "  Ana María ", lastName: "O’Neil-Smith", email: " ANA@EXAMPLE.COM ",
    phone: "+1 (605) 555-0123", location: "rapid_valley", consent: true, website: "",
  }), { firstName: "Ana María", lastName: "O’Neil-Smith", email: "ana@example.com", phone: "+16055550123", location: "rapid_valley", inquiryType: "callback", smsConsent: false });
  assert.deepEqual(normalizeSubmission({
    firstName: "Ana", lastName: "Smith", email: "a@example.com", phone: "6055550123",
    location: "black_hawk", inquiryType: "free_week_trial", consent: true,
  }).inquiryType, "free_week_trial");
  for (const inquiryType of ["callback", "free_week_trial", "price_match", "account_help", "access_help", "membership_help", "facility_issue"]) {
    assert.equal(normalizeSubmission({
      firstName: "Ana", lastName: "Smith", email: "a@example.com", phone: "6055550123",
      location: "black_hawk", inquiryType, consent: true,
    }).inquiryType, inquiryType);
  }
  for (const invalid of [
    {},
    { firstName: "Ana", lastName: "Smith", email: "bad", phone: "6055550123", location: "black_hawk", consent: true },
    { firstName: "Ana", lastName: "Smith", email: "a@example.com", phone: "123", location: "black_hawk", consent: true },
    { firstName: "Ana", lastName: "Smith", email: "a@example.com", phone: "6055550123", location: "rapid_city", consent: true },
    { firstName: "Ana", lastName: "Smith", email: "a@example.com", phone: "6055550123", location: "black_hawk", consent: false },
    { firstName: "Ana", lastName: "Smith", email: "a@example.com", phone: "6055550123", location: "black_hawk", consent: true, website: "bot" },
    { firstName: "Ana", lastName: "Smith", email: "a@example.com", phone: "6055550123", location: "black_hawk", consent: true, memberId: 42 },
    { firstName: "Ana", lastName: "Smith", email: "a@example.com", phone: "6055550123", location: "black_hawk", inquiryType: "anything", consent: true },
  ]) assert.equal(normalizeSubmission(invalid), null);
});

test("confirmed nonmember sales inquiry creates a prospect, saves opted-in SMS preferences, and conceals provider credentials", async (t) => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    const call = { url: new URL(url), options, text: options.body ? options.body.toString("utf8") : "" };
    calls.push(call);
    if (call.url.pathname === "/portal/api/v2/member/exists") return { status: 200, async json() { return { result: "Member not found" }; } };
    if (call.url.pathname === "/portal/api/v1/prospect/create") return { status: 200, async json() { return { result: "created", token: "private-token", memberid: 9182 }; } };
    return { status: 200, async json() { return { result: "updated" }; } };
  };
  const { app, startup, composition } = await application(fetchImpl);
  assert.equal(startup.status, "ready_for_separate_route_composition");
  assert.equal(startup.externalCallsPermitted, true);
  assert.deepEqual(composition, { mounted: true, path: "/public/help/prospect" });
  const running = await startApp(app); t.after(() => running.close());
  const result = await submit(running.url, {
    firstName: "Derek", lastName: "Cook", email: "derek@example.com",
    phone: "605-555-0123", location: "rapid_valley", inquiryType: "free_week_trial", consent: true, smsConsent: true, website: "",
  });
  assert.equal(result.response.status, 201);
  assert.equal(result.response.headers.get("access-control-allow-origin"), ORIGIN);
  assert.equal(result.response.headers.get("cache-control"), "no-store");
  assert.deepEqual(result.body, { ok: true, message: "Thanks. UGF staff will use the contact information you provided to follow up." });
  assert.equal(JSON.stringify(result.body).includes("9182"), false);
  assert.equal(JSON.stringify(result.body).includes("private-token"), false);
  assert.deepEqual(calls.map((call) => call.url.pathname), [
    "/portal/api/v2/member/exists", "/portal/api/v1/prospect/create", "/portal/api/v2/member/communication/preference",
  ]);
  assert.equal(calls[0].url.searchParams.get("email"), "derek@example.com");
  assert.equal(calls[0].url.searchParams.has("api_key"), false);
  assert.equal(calls[0].options.headers["X-GM-API-KEY"], API_KEY);
  assert.equal(calls[1].url.search, "");
  assert.equal(calls[1].options.method, "POST");
  assert.equal(calls[1].options.headers["X-GM-API-KEY"], API_KEY);
  assert.match(calls[1].options.headers["Content-Type"], /^multipart\/form-data; boundary=/);
  for (const expected of ["Derek", "Cook", "derek@example.com", "6055550123", "companyid\"\r\n\r\n2"] ) {
    assert.equal(calls[1].text.includes(expected), true);
  }
  assert.equal(calls[1].text.includes(API_KEY), false);
  assert.equal(calls[1].text.includes("Website free-week trial request (new members only)."), true);
  assert.match(calls[1].text, /SMS consent: yes, homepage form, \d{4}-\d{2}-\d{2}T[^,]+, IP (?:::ffff:)?127\.0\.0\.1, checkbox wording version homepage-sms-consent-2026-10-08-v1\./);
  const preferences = new URLSearchParams(calls[2].text);
  assert.equal(calls[2].options.headers["Content-Type"], "application/x-www-form-urlencoded");
  assert.equal(preferences.get("api_key"), API_KEY);
  assert.equal(preferences.get("token"), "private-token");
  assert.equal(preferences.get("sms_general"), "true");
  assert.equal(preferences.get("sms_booking"), "false");
  assert.equal(preferences.get("sms_membership"), "true");
  assert.equal(preferences.get("sms_account"), "true");
  assert.equal(preferences.get("sms_marketing"), "false");
  assert.equal(calls[2].url.search, "");
  for (const forbidden of ["memberid", "password", "credit", "billing"]) assert.equal(calls[1].text.includes(forbidden), false);
});

test("unchecked SMS consent explicitly disables every GymMaster SMS category", async (t) => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    const call = { url: new URL(url), options, text: options.body ? options.body.toString("utf8") : "" };
    calls.push(call);
    if (call.url.pathname === "/portal/api/v2/member/exists") return { status: 200, async json() { return { result: "Member not found" }; } };
    if (call.url.pathname === "/portal/api/v1/prospect/create") return { status: 200, async json() { return { token: "private-token", memberid: 9184 }; } };
    return { status: 200, async json() { return { result: "updated" }; } };
  };
  const { app } = await application(fetchImpl);
  const running = await startApp(app); t.after(() => running.close());
  const result = await submit(running.url, {
    firstName: "Ana", lastName: "Smith", email: "ana@example.com", phone: "6055550123",
    location: "black_hawk", inquiryType: "price_match", consent: true, smsConsent: false,
  });
  assert.equal(result.response.status, 201);
  const prospect = calls.find((call) => call.url.pathname === "/portal/api/v1/prospect/create");
  assert.match(prospect.text, /SMS consent: no, homepage form,/);
  const preferenceCall = calls.find((call) => call.url.pathname === "/portal/api/v2/member/communication/preference");
  const preferences = new URLSearchParams(preferenceCall.text);
  for (const name of ["sms_general", "sms_booking", "sms_membership", "sms_account", "sms_marketing"]) {
    assert.equal(preferences.get(name), "false");
  }
});

test("existing members route to staff feedback without creating prospects", async (t) => {
  for (const inquiryType of ["price_match", "account_help"]) {
    const calls = [];
    const fetchImpl = async (url, options) => {
      const call = { url: new URL(url), options, text: options.body ? options.body.toString("utf8") : "" };
      calls.push(call);
      if (call.url.pathname === "/portal/api/v2/member/exists") return { status: 200, async json() { return { result: { id: 42, current_member: true } }; } };
      if (call.url.pathname === "/wp-json/ugf/v1/help-followup") return { status: 200, async json() { return { ok: true }; } };
      throw new Error("prospect creation must not run");
    };
    const { app } = await application(fetchImpl);
    const running = await startApp(app); t.after(() => running.close());
    const result = await submit(running.url, {
      firstName: "Ana", lastName: "Smith", email: "ana@example.com", phone: "6055550123",
      location: "black_hawk", inquiryType, consent: true,
    });
    assert.equal(result.response.status, 201);
    assert.equal(calls.some((call) => call.url.pathname === "/portal/api/v1/prospect/create"), false);
    const feedback = calls.find((call) => call.url.pathname === "/wp-json/ugf/v1/help-followup");
    assert.ok(feedback);
    assert.equal(feedback.url.origin, "https://ultimategoalsfitness.com");
    assert.equal(feedback.options.headers["X-UGF-Help-Secret"], "test-only-support-secret-at-least-32-characters");
    const payload = JSON.parse(feedback.text);
    assert.equal(payload.recipient, "staff@ugf.club");
    assert.equal(payload.staffLabel, "Existing member");
    assert.equal(payload.smsConsent, false);
    assert.equal(JSON.stringify(result.body).includes("Existing member"), false);
  }
});

test("confirmed nonmember support inquiry creates a prospect and still notifies staff", async (t) => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    const call = { url: new URL(url), options, text: options.body ? options.body.toString("utf8") : "" };
    calls.push(call);
    if (call.url.pathname === "/portal/api/v2/member/exists") return { status: 200, async json() { return { result: "Member not found" }; } };
    if (call.url.pathname === "/portal/api/v1/prospect/create") return { status: 200, async json() { return { result: "created", token: "private-token", memberid: 9183 }; } };
    if (call.url.pathname === "/portal/api/v2/member/communication/preference") return { status: 200, async json() { return { result: "updated" }; } };
    if (call.url.pathname === "/wp-json/ugf/v1/help-followup") return { status: 200, async json() { return { ok: true }; } };
    throw new Error("unexpected provider call");
  };
  const { app } = await application(fetchImpl);
  const running = await startApp(app); t.after(() => running.close());
  const result = await submit(running.url, {
    firstName: "Ana", lastName: "Smith", email: "ana@example.com", phone: "6055550123",
    location: "black_hawk", inquiryType: "account_help", consent: true,
  });
  assert.equal(result.response.status, 201);
  assert.deepEqual(calls.map((call) => call.url.pathname), [
    "/portal/api/v2/member/exists", "/portal/api/v1/prospect/create", "/portal/api/v2/member/communication/preference", "/wp-json/ugf/v1/help-followup",
  ]);
  const feedback = calls.find((call) => call.url.pathname === "/wp-json/ugf/v1/help-followup");
  assert.ok(feedback);
  assert.equal(JSON.parse(feedback.text).staffLabel, "Possible member");
  assert.equal(JSON.parse(feedback.text).smsConsent, false);
});

test("preference delivery failure is logged without hiding a successfully created prospect", async (t) => {
  const calls = [];
  const warnings = [];
  const fetchImpl = async (url, options) => {
    const call = { url: new URL(url), options, text: options.body ? options.body.toString("utf8") : "" };
    calls.push(call);
    if (call.url.pathname === "/portal/api/v2/member/exists") return { status: 200, async json() { return { result: "Member not found" }; } };
    if (call.url.pathname === "/portal/api/v1/prospect/create") return { status: 200, async json() { return { token: "private-token", memberid: 9185 }; } };
    return { status: 503, async json() { return { error: "unavailable" }; } };
  };
  const client = createGymMasterProspectClient({
    baseUrl: "https://ugf.gymmasteronline.com/portal/api/v1/",
    apiKey: API_KEY,
    companyIds: { black_hawk: 1, rapid_valley: 2 },
    fetchImpl,
    logger: { warn(message) { warnings.push(message); } },
  });
  const app = express(); app.set("trust proxy", 1); app.use(express.json({ limit: "2kb" }));
  app.post("/public/help/prospect", createProspectCallbackHandler({
    client,
    supportClient: { async send() { throw new Error("should not send for sales inquiry"); } },
  }));
  const running = await startApp(app); t.after(() => running.close());
  const result = await submit(running.url, {
    firstName: "Ana", lastName: "Smith", email: "ana@example.com", phone: "6055550123",
    location: "rapid_valley", inquiryType: "free_week_trial", consent: true, smsConsent: true,
  });
  assert.equal(result.response.status, 201);
  assert.equal(result.body.ok, true);
  assert.deepEqual(warnings, ["GymMaster communication preference update failed after prospect creation"]);
  assert.deepEqual(calls.map((call) => call.url.pathname), [
    "/portal/api/v2/member/exists", "/portal/api/v1/prospect/create", "/portal/api/v2/member/communication/preference",
  ]);
});

test("invalid, bot, cross-origin, and provider-failed requests are rejected or concealed", async (t) => {
  let calls = 0;
  const { app } = await application(async () => { calls += 1; throw new Error("private provider failure"); });
  const running = await startApp(app); t.after(() => running.close());
  const invalid = await submit(running.url, { firstName: "", consent: true });
  assert.equal(invalid.response.status, 400); assert.equal(calls, 0);
  const bot = await submit(running.url, {
    firstName: "Ana", lastName: "Smith", email: "a@example.com", phone: "6055550123", location: "black_hawk", consent: true, website: "spam",
  });
  assert.equal(bot.response.status, 400); assert.equal(calls, 0);
  const failed = await submit(running.url, {
    firstName: "Ana", lastName: "Smith", email: "a@example.com", phone: "6055550123", location: "black_hawk", consent: true,
  });
  assert.equal(failed.response.status, 503);
  assert.deepEqual(failed.body, { error: "Callback requests are temporarily unavailable. Please try again shortly." });
  const crossOrigin = await submit(running.url, {
    firstName: "Ana", lastName: "Smith", email: "a@example.com", phone: "6055550123", location: "black_hawk", consent: true,
  }, "https://evil.example");
  assert.equal(crossOrigin.response.headers.get("access-control-allow-origin"), null);
});

// ---- Free-week details (start day, date of birth, home address) ----

const { parseFreeWeekDetails, normalizeSubmissionResult } = require("../src/goals-coach/ugf-gymmaster-prospect-callback");

const NOW = new Date("2026-12-07T18:00:00Z"); // Dec 7, 2026 11:00 AM America/Denver
const FREE_WEEK_BASE = {
  firstName: "Ana", lastName: "Smith", email: "ana@example.com", phone: "6055550123",
  location: "rapid_valley", inquiryType: "free_week_trial", consent: true, smsConsent: false, website: "",
};
const FREE_WEEK_DETAILS = {
  startDay: "2026-12-07", dateOfBirth: "2000-12-07",
  addressStreet: "3064 Covington St Ste 102", addressCity: "Rapid City", addressState: "sd", addressZip: "57703",
};

test("free-week details validate start day, 18+ date of birth and address", () => {
  const ok = parseFreeWeekDetails({ ...FREE_WEEK_DETAILS }, "free_week_trial", { requireFreeWeekDetails: true, now: NOW });
  assert.deepEqual(ok.details, {
    startDay: "2026-12-07", dateOfBirth: "2000-12-07",
    address: { street: "3064 Covington St Ste 102", city: "Rapid City", state: "SD", zip: "57703" },
  });
  const noState = parseFreeWeekDetails({ ...FREE_WEEK_DETAILS, addressState: "", addressZip: "57703-1234" }, "free_week_trial", { requireFreeWeekDetails: true, now: NOW });
  assert.equal(noState.details.address.state, ""); assert.equal(noState.details.address.zip, "57703-1234");
  // Denver "today" is Dec 6 at 8 PM MST even though UTC has already rolled to Dec 7.
  const lateEvening = new Date("2026-12-07T03:00:00Z");
  assert.ok(parseFreeWeekDetails({ ...FREE_WEEK_DETAILS, startDay: "2026-12-06" }, "free_week_trial", { requireFreeWeekDetails: true, now: lateEvening }).details);
  const bad = (override) => parseFreeWeekDetails({ ...FREE_WEEK_DETAILS, ...override }, "free_week_trial", { requireFreeWeekDetails: true, now: NOW });
  assert.ok(bad({ startDay: "2026-12-06" }).error, "past start day");
  assert.ok(bad({ startDay: "2027-06-01" }).error, "start day too far out");
  assert.ok(bad({ startDay: "2026-02-30" }).error, "impossible date");
  assert.ok(bad({ startDay: "12/07/2026" }).error, "not ISO");
  assert.match(bad({ dateOfBirth: "2008-12-08" }).error, /18 or older/, "turns 18 tomorrow");
  assert.ok(!bad({ dateOfBirth: "2008-12-07" }).error, "turns 18 today");
  assert.ok(bad({ dateOfBirth: "2027-01-01" }).error, "future DOB");
  assert.ok(bad({ dateOfBirth: "1850-01-01" }).error, "implausible DOB");
  assert.ok(bad({ addressStreet: "" }).error); assert.ok(bad({ addressCity: "" }).error); assert.ok(bad({ addressZip: "5770" }).error);
  assert.ok(bad({ addressState: "South Dakota" }).error);
  assert.ok(bad({ addressStreet: "1 Main\nBcc: x@y.z" }).error, "newline injection");
  assert.ok(bad({ addressStreet: "<script>" }).error);
  // Feb 29 edge: on Feb 29, 2028 someone born Mar 1, 2010 is still 17.
  const leap = new Date("2028-02-29T18:00:00Z");
  assert.match(parseFreeWeekDetails({ ...FREE_WEEK_DETAILS, startDay: "2028-02-29", dateOfBirth: "2010-03-01" }, "free_week_trial", { requireFreeWeekDetails: true, now: leap }).error, /18 or older/);
});

test("free-week details are optional until the require flag is on, and never accepted for other topics", () => {
  const blank = { startDay: "", dateOfBirth: "", addressStreet: "", addressCity: "", addressState: "", addressZip: "" };
  assert.equal(parseFreeWeekDetails({}, "free_week_trial", { now: NOW }).details, null);
  assert.equal(parseFreeWeekDetails(blank, "free_week_trial", { now: NOW }).details, null);
  const accepted = parseFreeWeekDetails({ ...FREE_WEEK_DETAILS, addressState: "   " }, "free_week_trial", { now: NOW });
  assert.equal(accepted.error, undefined);
  assert.equal(accepted.details.address.state, "");
  assert.equal(accepted.details.dateOfBirth, "2000-12-07");
  assert.ok(parseFreeWeekDetails({}, "free_week_trial", { requireFreeWeekDetails: true, now: NOW }).error);
  assert.ok(parseFreeWeekDetails(blank, "free_week_trial", { requireFreeWeekDetails: true, now: NOW }).error);
  assert.ok(parseFreeWeekDetails({ startDay: "2026-12-07" }, "free_week_trial", { now: NOW }).error, "partial details are rejected");
  assert.ok(parseFreeWeekDetails({ ...FREE_WEEK_DETAILS }, "price_match", { now: NOW }).error);
  assert.equal(parseFreeWeekDetails({}, "price_match", { requireFreeWeekDetails: true, now: NOW }).details, null);
  const result = normalizeSubmissionResult({ ...FREE_WEEK_BASE, ...FREE_WEEK_DETAILS }, { requireFreeWeekDetails: true, now: NOW });
  assert.equal(result.submission.freeWeekDetails.startDay, "2026-12-07");
  assert.equal(normalizeSubmissionResult({ ...FREE_WEEK_BASE }, { now: NOW }).submission.freeWeekDetails, undefined);
  assert.equal(normalizeSubmissionResult({ ...FREE_WEEK_BASE, ...FREE_WEEK_DETAILS }, { now: NOW }).submission.freeWeekDetails.address.zip, "57703");
});

test("free-week prospect saves DOB and address on GymMaster and puts every answer in the enquiry note", async (t) => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    const call = { url: new URL(url), options, text: options.body ? options.body.toString("utf8") : "" };
    calls.push(call);
    if (call.url.pathname === "/portal/api/v2/member/exists") return { status: 200, async json() { return { result: "Member not found" }; } };
    if (call.url.pathname === "/portal/api/v1/prospect/create") return { status: 200, async json() { return { result: "created", token: "private-token", memberid: 9190 }; } };
    return { status: 200, async json() { return { result: "updated" }; } };
  };
  const client = createGymMasterProspectClient({ baseUrl: "https://ugf.gymmasteronline.com/portal/api/v1/", apiKey: API_KEY, companyIds: { black_hawk: 1, rapid_valley: 2 }, fetchImpl });
  const app = express(); app.set("trust proxy", 1); app.use(express.json({ limit: "2kb" }));
  app.post("/public/help/prospect", createProspectCallbackHandler({
    client, requireFreeWeekDetails: true, now: () => NOW,
    supportClient: { async send() { throw new Error("new free-week contacts are emailed by GymMaster, not WordPress"); } },
  }));
  const running = await startApp(app); t.after(() => running.close());
  const missing = await submit(running.url, { ...FREE_WEEK_BASE });
  assert.equal(missing.response.status, 400); assert.equal(calls.length, 0);
  const minor = await submit(running.url, { ...FREE_WEEK_BASE, ...FREE_WEEK_DETAILS, dateOfBirth: "2012-01-01" });
  assert.equal(minor.response.status, 400); assert.match(minor.body.error, /18 or older/); assert.equal(calls.length, 0);
  const result = await submit(running.url, { ...FREE_WEEK_BASE, ...FREE_WEEK_DETAILS });
  assert.equal(result.response.status, 201);
  const prospect = calls.find((call) => call.url.pathname === "/portal/api/v1/prospect/create").text;
  for (const [name, value] of [["dob", "2000-12-07"], ["addressstreet", "3064 Covington St Ste 102"], ["addresscity", "Rapid City"], ["addressareacode", "57703"]]) {
    assert.equal(prospect.includes(`name="${name}"\r\n\r\n${value}\r\n`), true, name);
  }
  assert.match(prospect, /Preferred start day: 2026-12-07\nDate of birth: 2000-12-07\nHome address: 3064 Covington St Ste 102, Rapid City, SD 57703\n/);
  assert.equal(prospect.includes(API_KEY), false);
});

test("free-week follow-up email payload carries the new answers when the contact is not a confirmed new contact", async (t) => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    const call = { url: new URL(url), options, text: options.body ? options.body.toString("utf8") : "" };
    calls.push(call);
    if (call.url.pathname === "/portal/api/v2/member/exists") throw new Error("GymMaster down"); // classification "unknown"
    if (call.url.pathname === "/wp-json/ugf/v1/help-followup") return { status: 200, async json() { return { ok: true }; } };
    throw new Error("prospect creation must not run");
  };
  const { app } = await application(fetchImpl, configuration({ UGF_FREE_WEEK_REQUIRE_DETAILS: "true" }));
  const running = await startApp(app); t.after(() => running.close());
  const bad = await submit(running.url, { ...FREE_WEEK_BASE });
  assert.equal(bad.response.status, 400);
  const startDay = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Denver" }).format(new Date());
  const result = await submit(running.url, { ...FREE_WEEK_BASE, ...FREE_WEEK_DETAILS, startDay });
  assert.equal(result.response.status, 201);
  const payload = JSON.parse(calls.find((call) => call.url.pathname === "/wp-json/ugf/v1/help-followup").text);
  assert.equal(payload.recipient, "staff@ugf.club");
  assert.equal(payload.topic, "Free-week trial"); assert.equal(payload.staffLabel, "Possible member");
  assert.deepEqual(Object.fromEntries(["startDay", "dateOfBirth", "addressStreet", "addressCity", "addressState", "addressZip"].map((key) => [key, payload[key]])), {
    startDay, dateOfBirth: "2000-12-07", addressStreet: "3064 Covington St Ste 102", addressCity: "Rapid City", addressState: "SD", addressZip: "57703",
  });
});

test("require flag defaults off so the form can be deployed before the website change", async (t) => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    const call = { url: new URL(url), options, text: options.body ? options.body.toString("utf8") : "" };
    calls.push(call);
    const pathname = call.url.pathname;
    if (pathname === "/portal/api/v2/member/exists") return { status: 200, async json() { return { result: "Member not found" }; } };
    if (pathname === "/portal/api/v1/prospect/create") return { status: 200, async json() { return { token: "private-token", memberid: 9191 }; } };
    return { status: 200, async json() { return { result: "updated" }; } };
  };
  const { app } = await application(fetchImpl);
  const running = await startApp(app); t.after(() => running.close());
  const legacy = await submit(running.url, { ...FREE_WEEK_BASE });
  assert.equal(legacy.response.status, 201);
  const startDay = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Denver" }).format(new Date());
  const accepted = await submit(running.url, { ...FREE_WEEK_BASE, ...FREE_WEEK_DETAILS, startDay });
  assert.equal(accepted.response.status, 201);
  const prospects = calls.filter((call) => call.url.pathname === "/portal/api/v1/prospect/create");
  assert.equal(prospects.length, 2);
  assert.equal(prospects[0].text.includes("name=\"dob\""), false);
  assert.equal(prospects[0].text.includes("Preferred start day:"), false);
  assert.equal(prospects[1].text.includes(`name="dob"\r\n\r\n2000-12-07\r\n`), true);
  assert.equal(prospects[1].text.includes("name=\"addressstreet\"\r\n\r\n3064 Covington St Ste 102\r\n"), true);
  assert.equal(prospects[1].text.includes("name=\"addresscity\"\r\n\r\nRapid City\r\n"), true);
  assert.equal(prospects[1].text.includes("name=\"addressareacode\"\r\n\r\n57703\r\n"), true);
  assert.match(prospects[1].text, new RegExp(`Preferred start day: ${startDay}\\nDate of birth: 2000-12-07\\nHome address: 3064 Covington St Ste 102, Rapid City, SD 57703\\n`));
  const misnamed = await application(fetchImpl, configuration({ UGF_FREE_WEEK_REQUIRE_DETAILS: "TRUE" }));
  const misnamedRunning = await startApp(misnamed.app); t.after(() => misnamedRunning.close());
  const stillOptional = await submit(misnamedRunning.url, { ...FREE_WEEK_BASE });
  assert.equal(stillOptional.response.status, 201);
});
