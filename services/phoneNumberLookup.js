const { parsePhoneNumberFromString } = require("libphonenumber-js");
const { normalizePhoneNumber } = require("./mnotifyOtp");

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

module.exports = { buildPhoneNumberMatchPatterns };
