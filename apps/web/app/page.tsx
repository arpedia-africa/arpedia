import type { Metadata } from 'next';
import { Page, StoreBadges } from '@/components/chrome';
import { BookShelf, type ShelfBook } from '@/components/book-shelf';
import { HomeMotion } from '@/components/home-motion';
import { Phone } from '@/components/phone';
import { stores } from '@/lib/stores';
import './home.css';

export const metadata: Metadata = {
  alternates: { canonical: '/' },
};

type Vars = React.CSSProperties & Record<`--${string}`, string | number>;

const story = [
  {
    screen: '/screens/reader.png',
    alt: 'The Arpedia reader showing chapter 7 of Harmattan Letters, with a highlighted line',
    title: 'Read the first 10% free.',
    body: 'Every book opens with a free preview, so you can meet the characters and get a feel for the writing before you spend a thing. If it keeps you turning pages, unlock the whole book in one tap, or pay chapter by chapter as you read.',
    points: [
      'The price in credits is on the button before you tap',
      'Books you unlock stay yours, even if you cancel your plan',
      'Download them and read offline, on the bus or at home',
    ],
  },
  {
    screen: '/screens/discuss.png',
    alt: 'Readers and the author discussing a passage from chapter 7',
    title: 'Talk about the line that got you.',
    body: 'Highlight a passage and see what other readers made of it. Leave your own note, reply to theirs, and catch the author when they drop in to say what they meant. You only see comments up to where you have read.',
    points: [
      'Comments sit right on the passage',
      'Authors join the conversation on their own books',
      'No spoilers past your page',
    ],
  },
  {
    screen: '/screens/room.png',
    alt: 'A reading room with each member’s progress and the room chat',
    title: 'Read together.',
    body: 'Start a reading room for your book club, church group or friends. Share the code on WhatsApp, see how far everyone has gone, and talk through each chapter as you go, at your own pace.',
    points: ['Anyone can join with a code', 'See every member’s progress', 'One chat for the whole room'],
  },
];

/** Public domain classics. Cover art: Standard Ebooks (CC0), adapted from paintings whose painters died by 1922. */
const classics: ShelfBook[] = [
  { src: '/covers/pride-and-prejudice.jpg', title: 'Pride and Prejudice', author: 'Jane Austen' },
  { src: '/covers/anne-of-green-gables.jpg', title: 'Anne of Green Gables', author: 'L. M. Montgomery' },
  { src: '/covers/pilgrims-progress.jpg', title: 'The Pilgrim’s Progress', author: 'John Bunyan' },
  { src: '/covers/iola-leroy.jpg', title: 'Iola Leroy', author: 'Frances Ellen Watkins Harper' },
  { src: '/covers/little-women.jpg', title: 'Little Women', author: 'Louisa May Alcott' },
  { src: '/covers/jane-eyre.jpg', title: 'Jane Eyre', author: 'Charlotte Brontë' },
  { src: '/covers/pollyanna.jpg', title: 'Pollyanna', author: 'Eleanor H. Porter' },
  { src: '/covers/secret-garden.jpg', title: 'The Secret Garden', author: 'Frances Hodgson Burnett' },
  { src: '/covers/ben-hur.jpg', title: 'Ben-Hur', author: 'Lew Wallace' },
  { src: '/covers/persuasion.jpg', title: 'Persuasion', author: 'Jane Austen' },
];

const authorSteps = [
  {
    title: 'Apply in the app',
    body: 'Tell us about you and your writing. Our team reviews every application and gets back to you.',
  },
  {
    title: 'Upload your book',
    body: 'We check it, price it fairly from its length and protect every chapter, so it is only read in the app.',
  },
  {
    title: 'Meet your readers',
    body: 'Reply to comments on your passages, run your own club and post updates. Earnings are paid monthly.',
  },
];

const screens = [
  { src: '/screens/book.png', label: 'Book page', alt: 'A book page with price, rating and who is reading' },
  { src: '/screens/unlock.png', label: 'Unlock', alt: 'Unlocking a book with credits, price shown first' },
  {
    src: '/screens/reader-dark.png',
    label: 'Night reading',
    alt: 'The reader in night mode with a highlighted line',
  },
  {
    src: '/screens/reader-settings.png',
    label: 'Your way',
    alt: 'Reading settings: fonts, size, spacing and page colour',
  },
  { src: '/screens/library.png', label: 'Library', alt: 'The library with books in progress' },
  {
    src: '/screens/my-highlights.png',
    label: 'Highlights',
    alt: 'Highlights and notes gathered across your books',
  },
  { src: '/screens/community.png', label: 'Community', alt: 'Clubs, rooms and messages in one place' },
  { src: '/screens/explore.png', label: 'Explore', alt: 'Browsing the catalogue with prices in credits' },
  { src: '/screens/interests.png', label: 'Your genres', alt: 'Choosing the genres you love' },
  { src: '/screens/goal.png', label: 'Reading goal', alt: 'Setting a yearly reading goal' },
  { src: '/screens/credits.png', label: 'Credits', alt: 'Credit balance and top-up prices in naira' },
  {
    src: '/screens/plans.png',
    label: 'Plans',
    alt: 'Four plans, billed monthly, quarterly or yearly, with prices',
  },
  { src: '/screens/theme.png', label: 'Four colours', alt: 'Picking one of four app colours' },
  { src: '/screens/profile.png', label: 'Profile', alt: 'Your profile with books read and highlights' },
];

const plans = [
  { name: 'Mini', price: '₦525', per: 'a month', credits: '25 credits a month', books: '1 short story' },
  { name: 'Starter', price: '₦1,050', per: 'a month', credits: '50 credits a month', books: '1 novella' },
  {
    name: 'Standard',
    badge: 'Most popular',
    price: '₦3,000',
    per: 'a month',
    credits: '150 credits a month',
    books: 'about 2 novels',
  },
  {
    name: 'Avid Reader',
    price: '₦6,000',
    per: 'a month',
    credits: '300 credits a month',
    books: 'about 4 novels',
  },
];

const genres = [
  'Christian fiction',
  'Clean romance',
  'African literature',
  'Nigerian stories',
  'Faith',
  'Drama',
  'Short reads',
  'Personal growth',
];

const faqs = [
  {
    q: 'What does a plan include?',
    a: 'Credits every time your plan renews, a free preview of the first 10% of every book, and the whole community: clubs, rooms, notes and the authors themselves.',
  },
  {
    q: 'How much does a book cost?',
    a: 'The first 10% of every book is free. The rest costs 0.4 credits for every 250-word page, rounded down, so a 250-page book is 90 credits. You see the price before you unlock anything.',
  },
  {
    q: 'What happens to my books if I stop?',
    a: 'Books you unlock stay in your library for good. Unused plan credits roll over for one month, and you can pause for 1 to 3 months instead of cancelling.',
  },
  {
    q: 'Is there an iPhone app?',
    a: stores.appStore
      ? 'Yes. Arpedia is on Google Play and the App Store.'
      : 'Arpedia is on Google Play for Android today. The iPhone app is coming, and the App Store button will show here when it is ready.',
  },
  {
    q: 'Can I publish my book on Arpedia?',
    a: 'Yes. Apply in the app, then upload your manuscript as EPUB, Word or PDF. Every book is checked before it goes live, and you are paid monthly for what readers spend on it.',
  },
];

export default function Home() {
  return (
    <Page className="home">
      <HomeMotion />

      {/* Hero: the book shelf, one line, one action */}
      <section className="h-hero" aria-labelledby="hero-h">
        <BookShelf books={classics} />
        <div className="wrap h-hero__copy">
          <h1 className="h-title rise" id="hero-h" style={{ '--i': 1 } as Vars}>
            Never read a book alone again.
          </h1>
          <p className="h-sub rise" style={{ '--i': 2 } as Vars}>
            Christian novels, clean romance and African stories, with the readers and authors behind them.
          </p>
          <div className="h-cta rise" style={{ '--i': 3 } as Vars}>
            <StoreBadges />
          </div>
        </div>
      </section>

      {/* The app, in an orange band */}
      <section className="h-stage petals" aria-label="The Arpedia app">
        <div className="h-stage__phone" data-reveal>
          <Phone>
            <img
              src="/screens/home.png"
              alt="The Arpedia home screen with trending classics and Arpedia authors"
              width={750}
              height={1560}
              loading="lazy"
            />
          </Phone>
          <span className="h-float h-float--a pill night">First 10% free</span>
          <span className="h-float h-float--b pill">14 reading now</span>
        </div>
      </section>

      {/* Try before you pay */}
      <section className="h-free wrap" aria-labelledby="free-h">
        <h2 className="h-head" id="free-h" data-reveal>
          Try every book before you pay.
        </h2>
        <p className="h-sub" data-reveal style={{ '--d': 1 } as Vars}>
          The first 10% is free, so you only spend credits on the books you love.
        </p>
        <div className="h-bar" data-reveal style={{ '--d': 2 } as Vars}>
          <div className="h-bar__track" aria-hidden>
            <span className="h-bar__fill" />
          </div>
          <p className="h-bar__legend">
            <b>First 10% free</b>
            <span>The rest, when you are ready</span>
          </p>
        </div>
      </section>

      {/* Story: pinned phone, steps scroll past */}
      <section className="h-story wrap" id="readers" aria-labelledby="story-h">
        <h2 className="h-head" id="story-h" data-reveal>
          A book is where the conversation starts.
        </h2>
        <div className="h-story__grid">
          <ol className="h-steps">
            {story.map((s, i) => (
              <li key={s.title} className={`h-step${i === 0 ? ' on' : ''}`} data-step={i} data-reveal>
                <span className="h-step__n">0{i + 1}</span>
                <h3>{s.title}</h3>
                <p>{s.body}</p>
                <ul className="h-step__pts">
                  {s.points.map((pt) => (
                    <li key={pt}>{pt}</li>
                  ))}
                </ul>
                <Phone className="phone--sm h-step__phone">
                  <img src={s.screen} alt={s.alt} width={750} height={1560} loading="lazy" />
                </Phone>
              </li>
            ))}
          </ol>
          <div className="h-story__pin" aria-hidden>
            <Phone>
              {story.map((s, i) => (
                <img
                  key={s.screen}
                  src={s.screen}
                  alt=""
                  width={750}
                  height={1560}
                  loading="lazy"
                  data-screen={i}
                  className={i === 0 ? 'on' : undefined}
                />
              ))}
            </Phone>
          </div>
        </div>
      </section>

      {/* More of the app */}
      <section className="h-rail" aria-labelledby="rail-h">
        <h2 className="h-head wrap" id="rail-h" data-reveal>
          Everything in one app.
        </h2>
        <div className="h-rail__view">
          <ul className="h-rail__list">
            {[...screens, ...screens].map((s, i) => {
              const copy = i >= screens.length;
              return (
                <li key={`${s.src}-${i}`} aria-hidden={copy || undefined} style={{ '--i': i % 7 } as Vars}>
                  <div className="h-rail__bob">
                    <Phone className="phone--sm">
                      <img src={s.src} alt={copy ? '' : s.alt} width={750} height={1560} loading="lazy" />
                    </Phone>
                  </div>
                  <span>{s.label}</span>
                </li>
              );
            })}
          </ul>
        </div>
      </section>

      {/* Genres marquee: motion without more pictures */}
      <div className="h-marquee" aria-hidden>
        <div className="h-marquee__track">
          {[...genres, ...genres].map((g, i) => (
            <span key={`${g}-${i}`}>{g}</span>
          ))}
        </div>
      </div>

      {/* Credits */}
      <section className="h-credits wrap" id="credits" aria-labelledby="credits-h">
        <div className="h-center" data-reveal>
          <h2 className="h-head" id="credits-h">
            Credits, in plain naira.
          </h2>
          <p className="h-sub">Your plan tops up your credits. Every book shows its price before you tap.</p>
        </div>
        <div className="h-plans">
          {plans.map((p, i) => (
            <article
              key={p.name}
              className={`h-plan${p.badge === 'Most popular' ? ' h-plan--pop' : ''}`}
              data-reveal
              style={{ '--d': i } as Vars}
            >
              <header>
                <h3>{p.name}</h3>
                {p.badge ? <span className="pill">{p.badge}</span> : null}
              </header>
              <p className="h-plan__price">
                {p.price} <small>{p.per}</small>
              </p>
              <p className="h-plan__meta">
                {p.credits} · {p.books}
              </p>
            </article>
          ))}
        </div>
        <p className="h-fine" data-reveal>
          Billed by Google Play, renewed until you cancel. Pay quarterly to save 5% or yearly to save 10%;
          credits still arrive every month. Credit packs from ₦500 for 25 credits.{' '}
          <a href="/legal/refunds">Refund policy</a>
        </p>
      </section>

      {/* Authors */}
      <section className="h-authors petals" id="authors" aria-labelledby="authors-h">
        <div className="wrap">
          <div className="h-center">
            <p className="h-chip h-chip--dark" data-reveal>
              For authors
            </p>
            <h2 className="h-head" id="authors-h" data-reveal>
              Your readers are already here.
            </h2>
            <p className="h-sub" data-reveal>
              Publish your book where people read it together, talk about it and come back for the next one.
            </p>
          </div>
          <ol className="h-asteps">
            {authorSteps.map((st, i) => (
              <li key={st.title} data-reveal style={{ '--d': i } as Vars}>
                <span className="h-asteps__n">0{i + 1}</span>
                <h3>{st.title}</h3>
                <p>{st.body}</p>
              </li>
            ))}
          </ol>
          <div className="h-center">
            <a className="h-link h-link--light" href="/legal/author-agreement" data-reveal>
              Read the Author Agreement <span aria-hidden>→</span>
            </a>
          </div>
        </div>
      </section>

      {/* FAQ */}
      <section className="h-faq wrap" id="faq" aria-labelledby="faq-h">
        <h2 className="h-head h-center" id="faq-h" data-reveal>
          Questions
        </h2>
        <div className="h-faq__list" data-reveal>
          {faqs.map((f) => (
            <details key={f.q}>
              <summary>{f.q}</summary>
              <p>{f.a}</p>
            </details>
          ))}
        </div>
      </section>

      {/* Download */}
      <section className="h-download petals" id="download" aria-labelledby="download-h">
        <div className="wrap h-center" data-reveal>
          <h2 className="h-head" id="download-h">
            There is a room waiting for your next book.
          </h2>
          <StoreBadges />
        </div>
      </section>
    </Page>
  );
}
