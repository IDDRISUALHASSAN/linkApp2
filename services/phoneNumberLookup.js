const { parsePhoneNumberFromString } = require("libphonenumber-js");
const { normalizePhoneNumber } = require("./mnotifyOtp");

// Fallback patterns for numbers that libphonenumber cannot normalize
// (e.g. test accounts like "0000000000" or numbers with wrong country codes
// like +234547595534 that are still registered in the DB with that exact
// string). Matches stored PhoneNumbers that END with the raw digits entered.
const buildRawDigitPatterns = (phoneNumbers) => {
  const digitCandidates = new Set();
  for (const phoneNumber of phoneNumbers) {
    const rawDigits = String(phoneNumber || "").replace(/\D/g, "");
    if (!rawDigits) continue;
    digitCandidates.add(rawDigits);
    if (rawDigits.length > 9) digitCandidates.add(rawDigits.slice(-9));
  }
  return [...digitCandidates]
    .filter((digits) => digits.length >= 8)
    .map((digits) => `${digits.split("").join("\\D*")}$`);
};

// Fallback lookup used when the number cannot be normalized to E.164.
// Tries an exact stored-string match first, then a digits-suffix match.
// Returns a single unambiguous match or null.
const findUserByRawPhoneNumber = async (User, phoneNumber, projection = "") => {
  const raw = String(phoneNumber || "").trim();
  if (!raw) return null;
  const selectedFields = ["PhoneNumber", projection].filter(Boolean).join(" ");

  const exact = await User.findOne({ PhoneNumber: raw })
    .select(selectedFields)
    .lean();
  if (exact) return exact;

  const patterns = buildRawDigitPatterns([raw]);
  if (!patterns.length) return null;
  const candidates = await User.find({
    $or: patterns.map((pattern) => ({ PhoneNumber: { $regex: pattern } })),
  })
    .select(selectedFields)
    .lean();
  // Prefer a candidate whose digits match the raw digits entered
  const rawDigits = raw.replace(/\D/g, "");
  const suffixMatches = candidates.filter((c) => {
    const storedDigits = String(c.PhoneNumber || "").replace(/\D/g, "");
    return storedDigits.endsWith(rawDigits) || rawDigits.endsWith(storedDigits);
  });
  return suffixMatches.length === 1 ? suffixMatches[0] : null;
};

const findUserByPhoneNumber = async (User, phoneNumber, projection = "") => {
  const normalized = normalizePhoneNumber(phoneNumber);

  const selectedFields = ["PhoneNumber", projection].filter(Boolean).join(" ");

  if (normalized) {
    const exactMatch = await User.findOne({ PhoneNumber: normalized })
      .select(selectedFields)
      .lean();
    if (exactMatch) return exactMatch;

    const patterns = buildPhoneNumberMatchPatterns([normalized]);
    if (patterns.length) {
      const candidates = await User.find({
        $or: patterns.map((pattern) => ({ PhoneNumber: { $regex: pattern } })),
      })
        .select(selectedFields)
        .lean();
      const matches = candidates.filter(
        (candidate) => normalizePhoneNumber(candidate.PhoneNumber) === normalized,
      );
      if (matches.length === 1) return matches[0];
      // Ambiguous or no match — try the raw fallback before giving up,
      // in case the target is stored in a non-normalizable format.
      if (matches.length === 0) {
        return findUserByRawPhoneNumber(User, phoneNumber, projection);
      }
      return null;
    }
  }

  // Number could not be normalized (invalid/test numbers) — fall back to
  // raw matching so registered users can still be found and messaged.
  return findUserByRawPhoneNumber(User, phoneNumber, projection);
};

const buildPhoneNumberMatchPatterns = (phoneNumbers, countryCode) => {
  const digitCandidates = new Set();

  for (const phoneNumber of phoneNumbers) {
    const normalized = normalizePhoneNumber(phoneNumber, countryCode);
    if (!normalized) continue;

    const internationalDigits = normalized.replace(/\D/g, "");
    digitCandidates.add(internationalDigits);
    digitCandidates.add(`00${internationalDigits}`);

    const parsed = parsePhoneNumberFromString(normalized);
    if (parsed?.isValid()) {
      const nationalDigits = parsed.formatNational().replace(/\D/g, "");
      const nationalSignificantDigits = parsed.nationalNumber;
      digitCandidates.add(nationalDigits);
      digitCandidates.add(nationalSignificantDigits);
      digitCandidates.add(`${parsed.countryCallingCode}${nationalDigits}`);
    }

    const rawDigits = String(phoneNumber).replace(/\D/g, "");
    if (rawDigits) digitCandidates.add(rawDigits);
  }

  return [...digitCandidates]
    .filter((digits) => digits.length > 0)
    .map((digits) => `^\\D*${digits.split("").join("\\D*")}\\D*$`);
};

module.exports = {
  buildPhoneNumberMatchPatterns,
  buildRawDigitPatterns,
  findUserByPhoneNumber,
  findUserByRawPhoneNumber,
};
