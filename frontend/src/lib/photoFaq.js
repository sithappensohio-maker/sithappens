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
      a: "Your gallery opens on ShootProof, our gallery partner, in a new tab. There you can pick favourites and order digital images, prints and other products. Photo orders are placed and paid for on ShootProof, not in this app. A gallery we delivered before moving to ShootProof still opens where it always did: its button takes you to the right place." },
    { q: "How do I pay the session fee?",
      a: account
        ? "Some sessions are paid online when you book; others are paid when you arrive. Each session type above says which."
        : "Some sessions are paid online when you book; others are paid when you arrive. Each of your sessions on this page says which, and shows a Pay button when there is something to pay online." },
    { q: "Can I change or cancel a session?",
      a: `Yes. Open the session under My Sessions ${account ? "in your account" : "on this page"} to cancel it, or to move it where that session includes a move, or message us. How much of a paid session fee comes back depends on that session's cancellation terms: they are shown before you book, and the exact amounts are shown again before you cancel.` },
    ...(account ? [{ q: "Do I need an account to book?", a: "Yes. Creating one takes a minute, and it is where your booking, your session details and your finished gallery live." }] : []),
  ];
}
