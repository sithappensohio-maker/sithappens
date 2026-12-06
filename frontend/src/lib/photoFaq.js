// The photography questions customers ask, answered once for both places
// they are shown: the client's Photography page ("portal") and the public
// /photography page ("public"). The numbers and the fee wording are the
// studio's own (server: `studio` on /portal/photography/sessions and
// /public/photography); the fallbacks only show if that read failed.

const FEE_FALLBACK = "The session fee covers your session, the photographer's time, editing and a private online gallery. "
  + "Digital images, prints and other products are bought separately from your gallery.";

export function photoFaqItems(studio, where = "portal") {
  const days = Number(studio?.gallery_days || 0);
  const account = where === "public";
  return [
    { q: "What does the session fee cover?", a: studio?.fee_notice || FEE_FALLBACK },
    { q: "When will my photos be ready?",
      a: `${days ? `Usually within ${days} days of your session` : "A little while after your session"}. We'll email you when your gallery is ready, and it will appear ${account ? "in your account" : "at the top of this page"}.` },
    { q: "How do I see and order my photos?",
      a: "Your gallery opens on Pixieset, our gallery partner, in a new tab. There you can pick favourites and order digital images, prints and other products. Photo orders are placed and paid for on Pixieset, not in this app." },
    { q: "How do I pay the session fee?",
      a: account
        ? "Some sessions are paid online when you book; others are paid when you arrive. Each session type above says which."
        : "Some sessions are paid online when you book; others are paid when you arrive. Each of your sessions on this page says which, and shows a Pay button when there is something to pay online." },
    { q: "Can I change or cancel a session?",
      a: `Yes. Use your bookings ${account ? "in your account" : "on the portal home"}, or message us. If a session you've paid for is cancelled before it happens, the session fee is refunded.` },
    ...(account ? [{ q: "Do I need an account to book?", a: "Yes. Creating one takes a minute, and it is where your booking, your session details and your finished gallery live." }] : []),
  ];
}
