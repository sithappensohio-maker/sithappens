// The vaccines the app knows. Settings → Vaccine Requirements (the list for
// every service) and Settings → Compliance Rules (a list per service) both
// pick from these, so a requirement is never a typed name that no dog can match.
export const VAX_OPTIONS = [
  { key: "rabies", label: "Rabies" },
  { key: "bordetella", label: "Bordetella" },
  { key: "dhpp", label: "DHPP" },
  { key: "lepto", label: "Leptospirosis" },
  { key: "flu", label: "Canine Flu" },
  { key: "heartworm", label: "Heartworm" },
];
export const VAX_KEYS = VAX_OPTIONS.map((v) => v.key);
