/* The Privacy Policy's words (page: PublicPrivacy.jsx, address: /privacy).
 *
 * Written 2026-11-28 because the site had no privacy policy, and connecting
 * Google (a Meet link per video session) needs one to link to. Every
 * statement here describes something the app really does; when the app
 * changes what it collects or who it shares with, this file changes with it,
 * and UPDATED moves.
 *
 * It is the business's statement to its clients, in plain language. It was
 * drafted for the owner to read and correct, not written by a lawyer.
 *
 * Each section: { key, title, intro?, points?: [..], outro? }. A point is a
 * string, or { lead, text } to start with a bold phrase.
 */
export const UPDATED = "November 28, 2026";
export const BUSINESS = "Sit Happens Dog Training";

export const PRIVACY_INTRO = [
  `${BUSINESS} ("we", "us") cares for and trains dogs, and this website is where our clients book, pay, shop and keep up with their dog's training. This page says what information we collect when you use it, why, and who else sees it.`,
  "The short version: we collect what we need to look after your dog and run your account, we share it only with the companies that help us do that, and we do not sell it.",
];

export const PRIVACY_SECTIONS = [
  {
    key: "collect",
    title: "What we collect",
    intro: "Information you give us:",
    points: [
      { lead: "About you.", text: "Your name, email address, phone number and, if you give it, your address and emergency contact." },
      { lead: "About your dog.", text: "Name, breed, age, vaccination records and certificates you upload, feeding and medication instructions, health and behavior notes." },
      { lead: "Photos and videos.", text: "Pictures and videos you upload, such as practice videos or a video of a problem you want help with." },
      { lead: "What you book and buy.", text: "Bookings, training programs, shop orders, gift cards, and a shipping address when something is shipped to you." },
      { lead: "What you tell us.", text: "Questions, messages, forms and reviews you send through the site." },
    ],
    outro: "Information created as you use the site: your dog's visit and training history, report cards and care notes our staff write, records of payments and receipts, and basic technical details (such as your IP address, browser type and sign-in times) that we use to keep accounts secure.",
  },
  {
    key: "payments",
    title: "Payments",
    points: [
      "Card payments are handled by Stripe. Your card number goes straight to Stripe: we never see or store your full card number.",
      "We keep a record of what was paid, when, and how, so we can give you receipts and keep our books.",
    ],
  },
  {
    key: "use",
    title: "How we use it",
    points: [
      "To care for your dog safely and the way you asked.",
      "To run your account: bookings, payments, receipts, orders and training.",
      "To send you emails about your account, such as confirmations, reminders, receipts and replies to your questions, and occasional news from us.",
      "To keep the site and your account secure, and to fix problems.",
      "To keep the business and tax records we are required to keep.",
    ],
  },
  {
    key: "share",
    title: "Who we share it with",
    intro: "We do not sell your information, and we do not share it for advertising. We share it only with companies that help us run the business, and only what each one needs:",
    points: [
      { lead: "Stripe", text: "to take card payments and send refunds." },
      { lead: "Resend", text: "to deliver the emails we send you." },
      { lead: "Google", text: "to host video calls (Google Meet), and to supply the fonts this site displays." },
      { lead: "Printify and FedEx", text: "to make and ship shop orders, which means they receive the shipping name and address for that order." },
      { lead: "Cloudflare", text: "to deliver this website and protect it from attacks." },
    ],
    outro: "We may also share information when your dog's health or safety needs it (for example with a veterinarian in an emergency), or when the law requires us to.",
  },
  {
    key: "video",
    title: "Video sessions and Google",
    points: [
      "Video sessions take place on Google Meet. When you join a call, Google handles the call itself under Google's own privacy policy.",
      "We will not record a video session without asking you first.",
      "This site connects to our own Google account for one purpose: to create the Google Meet link for each session, and to show us which Google account is connected. It does not access your Google account, and it does not read anyone's email, contacts, calendar or files.",
      "Our use of information received from Google APIs adheres to the Google API Services User Data Policy, including the Limited Use requirements.",
    ],
  },
  {
    key: "cookies",
    title: "Cookies and similar technology",
    points: [
      "When you sign in, the site stores a sign-in token in your browser so you stay signed in. It also stores small preferences, such as what is in your cart.",
      "We do not use advertising cookies or third-party tracking tools.",
      "We keep our own record of which shop pages are viewed so we can improve the shop. It is not shared, and it is deleted after about six months.",
      "The site loads fonts and icons from Google Fonts and Cloudflare, so those services receive your IP address when a page loads.",
    ],
  },
  {
    key: "keep",
    title: "How long we keep it",
    points: [
      "We keep your account and your dog's records while you are a client, and afterwards for as long as we need them for business and tax records.",
      "Videos you send us for a video session or a question are deleted after a limited time once the session is over or the question is answered.",
      "If you ask us to delete your information, we will, except for what we are required to keep (such as payment records).",
    ],
  },
  {
    key: "security",
    title: "How we protect it",
    points: [
      "Passwords are stored scrambled, so not even we can read them, and you can turn on two-step sign-in for extra protection.",
      "The site is served over an encrypted connection, and staff see only what their job needs.",
      "No website can promise perfect security. If something ever goes wrong that affects your information, we will tell you.",
    ],
  },
  {
    key: "choices",
    title: "Your choices",
    points: [
      "You can see and update most of your information, and your dog's, in your portal.",
      "You can ask us for a copy of your information, to correct it, or to delete it.",
      "You can ask us to stop sending news emails. We will still send emails you need about your account, such as receipts and booking confirmations.",
    ],
  },
  {
    key: "children",
    title: "Children",
    points: ["This site is for adults. We do not knowingly collect information from children under 13."],
  },
  {
    key: "changes",
    title: "Changes to this policy",
    points: ["If we change this policy we will post the new version here and change the date at the top. If the change is a big one, we will tell you by email."],
  },
];
