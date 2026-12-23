import type { Metadata } from "next";
import Link from "next/link";
import type { CSSProperties, ReactNode } from "react";
import type { Lang } from "@/lib/experiment-words";
import { RECORDINGS } from "@/lib/demo-client";
import { Experiment } from "./experiment";
import { Icon } from "./icon";
import { SOURCE } from "./top";

const CONNECT = "claude mcp add yedican --scope user -- node C:/yedican/dev/assistant.mjs";

/** The review of a real project with Claude Code on 23 December 2026: which events each step took, of 18. */
const TRIAL = [[[3, 4]], [[5, 6]], [[7, 8]], [[9, 10], [12, 13]], [[14, 15]], [[16, 17]]] as const;
const CLOSED = 10;
/** Thousands of tokens weighted by price, from docs/examples/assistant-cost.json. */
const LOOKUPS = [[10, 5.1, 5.7], [50, 10.8, 6.4], [200, 31.2, 12.1], [400, 58.5, 14.9]] as const;

const WORDS = {
  en: {
    title: "Your AI agent goes on where it stopped",
    lead: "YediCan records every step an agent finishes. If the session ends, the token limit is reached or the machine dies, "
      + "the next one continues instead of starting again. Made for long jobs.",
    try: "Kill an agent yourself", code: "Code on GitHub",
    art: "Seven lives, one lost",
    real: "A real job, closed in the middle",
    realText: "Claude Code reviewed a real project in six steps. The window was closed during step 4. In a new session, the only "
      + "message was “continue”.",
    steps: ["Backend", "API contract", "Mobile app", "Admin panel", "Website, deployment", "Report"],
    first: "first session, closed by hand", second: "new session: “continue”",
    after: "What finishing the job cost after that", with: "Continuing with YediCan", over: "Starting over (estimate)", k: "k",
    realNote: "Thousands of tokens, weighted by price. The estimate adds what the three finished steps had cost in the first "
      + "session. The job was not run a second time without YediCan.",
    why: "Why not a Markdown file?",
    whyText: "That question is how this project began. For short work, a well-kept PROGRESS.md is nearly as good. But the file "
      + "grows and is read as a whole every time. YediCan gives the goal, the decisions, short summaries and the next step.",
    lookup: "What it costs a new session to learn where the job stands", steps_: (n: number) => `after ${n} steps`, md: "PROGRESS.md",
    lookupNote: "Thousands of tokens, weighted by price. Median of three runs with the real Claude Code.",
    more: ["You choose how often a long job is summarised.", "Decisions are shown to every new session.", "Older steps can be searched.",
      "Only one session at a time works on a job.", "Risky steps can wait for a person.", "The panel shows every step, live and afterwards."],
    price: "The price: work that is never interrupted became 16% more expensive, because records cost tokens too. For short work in one go you do not need YediCan.",
    measured: "How it was measured, with all results",
    data: "Where does the data go?",
    dataText: "YediCan has no server and no account. It keeps the goal, the steps and their results in a database on your "
      + "computer, and connects to nothing else.",
    dataLimit: "It does not change what your assistant does: with Claude Code, whatever Claude reads still goes to Anthropic. "
      + "The built-in agent works with a local model instead. The database has no password and is not encrypted, so keep "
      + "secrets out of the results.",
    use: "Use it with Claude Code",
    useSteps: [
      <>Install it as the <a href={`${SOURCE}#readme`}>README</a> says. It needs Python and Node, but no Docker.</>,
      <>Connect it once. Use the folder where you put YediCan:</>,
      <>Say “plan this in YediCan” for longer work, and “continue” in a new session.</>,
    ],
    rivals: "How it differs from similar tools",
    rivalsText: "All of these keep something for the next session. This is what their own documentation said in December 2026.",
    others: [
      ["Beads", "https://github.com/gastownhall/beads", "A graph of tasks for several agents, synced between machines. The closest one, and better for teams.",
        "The next session takes over by itself, without a clean-up command, and a long job cannot go on without its summaries."],
      ["claude-mem", "https://github.com/thedotmack/claude-mem", "A second agent takes notes of everything you do, for later search.",
        "Needs no second model. Knows which step is done, what comes next and who holds the job."],
      ["Task Master", "https://github.com/eyaltoledano/claude-task-master", "Turns a product description into tasks, with model calls of its own.",
        "Leaves the plan to your assistant and looks after the work until it is finished."],
      ["claude --resume", "https://code.claude.com/docs", "Reopens the old conversation. The best choice right after a short job was cut off.",
        "Starts fresh and gives only what is needed, also days later or after a very long job."],
    ],
    here: "YediCan: ",
    wrong: "What else can go wrong",
    wrongText: "Each of these runs was recorded from the real engine. Open one and replay it event by event.",
    situations: [
      ["waiting_approval", "A person has to agree", "The run pauses before it pays. Approve or reject it yourself."],
      ["worker_lost_and_resumed", "A worker dies while it pays", "The payment is sent again with the same key, so the receiver can tell that it is the same one."],
      ["handed_over", "A new version is installed", "The old worker finishes its step and hands the run over. Nothing runs twice."],
      ["retry_after_failure", "The model does not answer", "The step is tried again, and the budget counts both tries."],
      ["budget_exceeded", "The budget is used up", "The run stops before the step that would cost too much, not after it."],
      ["worker_crash_limit", "One step kills every worker", "After five workers the run is given up, so it cannot take down all."],
    ],
    all: "All recorded runs, as the panel lists them",
    how: "How it works",
    rules: [
      ["Every step is recorded", "A finished step and its result go into PostgreSQL together. What is recorded never runs again."],
      ["A worker only borrows a run", "It has the run for 15 seconds and renews that as long as it lives. If it dies, the time runs out and another worker takes over."],
      ["A worker that comes back is refused", "Maybe it was not dead, only frozen. Each takeover has a new number, and writes with an old number do not count."],
    ],
    once: "The step that was interrupted runs again, so steps run at least once. An effect outside, such as a payment, happens "
      + "once only if the receiver honours the key that YediCan sends along.",
    tested: ["3,046", "worker processes were killed in three long tests, on Linux and Windows.", "No finished step was lost, and none was recorded twice."],
    tests: "All measurements",
    name: <><em lang="tr">Yedi can</em> is Turkish for seven lives, which is how many a cat has there. This is a portfolio
      project. For large systems in production, choose Temporal or LangGraph.</>,
  },
  tr: {
    title: "Yapay zekâ ajanın kaldığı yerden devam etsin",
    lead: "YediCan, ajanın bitirdiği her adımı kaydeder. Oturum kapansa, token limiti dolsa ya da makine çökse bile sıradaki "
      + "baştan başlamaz, kalan işe devam eder. Uzun ve büyük işler için.",
    try: "Bir ajanı kendin öldür", code: "GitHub’da kod",
    art: "Yedi can, biri gitmiş",
    real: "Ortasında kapatılan gerçek bir iş",
    realText: "Claude Code gerçek bir projeyi altı adımda inceledi. 4. adımda pencere kapatıldı. Yeni oturuma yalnızca “devam et” "
      + "yazıldı.",
    steps: ["Backend", "API sözleşmesi", "Mobil uygulama", "Yönetim paneli", "Web sitesi, dağıtım", "Rapor"],
    first: "ilk oturum, elle kapatıldı", second: "yeni oturum: “devam et”",
    after: "Bundan sonra işi bitirmenin maliyeti", with: "YediCan ile devam", over: "Baştan başlasaydı (tahmin)", k: " bin",
    realNote: "Fiyatına göre ağırlıklı token. Tahmin, biten üç adımın ilk oturumdaki maliyetini ekler. İş, YediCan olmadan "
      + "ikinci kez yapılmadı.",
    why: "Neden .md dosyası değil?",
    whyText: "Bu proje tam da bu soruyla başladı. Kısa işlerde iyi tutulan bir PROGRESS.md neredeyse aynı işi görür. Ama dosya "
      + "büyür ve her seferinde baştan sona okunur. YediCan ise hedefi, kararları, kısa özetleri ve sıradaki adımı verir.",
    lookup: "Yeni oturumun nerede kalındığını öğrenme maliyeti", steps_: (n: number) => `${n} adımdan sonra`, md: "PROGRESS.md",
    lookupNote: "Fiyatına göre ağırlıklı token. Gerçek Claude Code ile üç denemenin ortancası.",
    more: ["Uzun işin kaç adımda bir özetleneceğini sen seçersin.", "Alınan kararları her yeni oturum görür.", "Eski adımlarda arama yapılabilir.",
      "Bir işte aynı anda tek oturum çalışır.", "Riskli adımlar bir insanın onayını bekleyebilir.", "Panel her adımı canlı ve sonradan gösterir."],
    price: "Bedeli: Hiç kesilmeyen iş %16 pahalılaştı, çünkü kayıt tutmak da token harcar. Tek seferde biten kısa işte YediCan’a gerek yok.",
    measured: "Nasıl ölçüldü, bütün sonuçlar (İngilizce)",
    data: "Verin nereye gidiyor?",
    dataText: "YediCan’ın sunucusu ve üyeliği yok. Hedefi, adımları ve sonuçları senin bilgisayarındaki bir veritabanında tutar, "
      + "başka hiçbir yere bağlanmaz.",
    dataLimit: "Kullandığın asistanın yaptığını ise değiştirmez: Claude Code’da Claude’un okudukları yine Anthropic’e gider. "
      + "YediCan’ın kendi ajanı bunun yerine yerel bir modelle çalışır. Veritabanının parolası yoktur ve içindekiler şifrelenmez, bu yüzden sonuçlara parola "
      + "ve anahtar yazma.",
    use: "Claude Code ile kullan",
    useSteps: [
      <><a href={`${SOURCE}#readme`}>README</a>’deki gibi kur. Python ve Node gerekir, Docker gerekmez.</>,
      <>Bir kez bağla. YediCan’ı koyduğun klasörü yaz:</>,
      <>Uzun bir işte “bunu YediCan’da planla” de, yeni oturumda “devam et” yaz.</>,
    ],
    rivals: "Benzer araçlardan farkı ne?",
    rivalsText: "Bunların hepsi sonraki oturum için bir şey saklar. Bilgiler, Aralık 2026’da kendi belgelerinde yazanlardır.",
    others: [
      ["Beads", "https://github.com/gastownhall/beads", "Birden çok ajan için, makineler arasında eşitlenen bir görev ağı. En yakın benzeri, ekipler için daha uygun.",
        "Sonraki oturum temizlik komutu beklemeden kendiliğinden devralır, uzun iş özeti yazılmadan ilerlemez."],
      ["claude-mem", "https://github.com/thedotmack/claude-mem", "İkinci bir ajan yaptığın her şeyi, sonra aranabilsin diye not alır.",
        "İkinci bir model kullanmaz. Hangi adımın bittiğini, sırada ne olduğunu ve işin kimde olduğunu bilir."],
      ["Task Master", "https://github.com/eyaltoledano/claude-task-master", "Ürün tarifini, kendi model çağrılarıyla görevlere böler.",
        "Planı asistanına bırakır, işi bitene kadar takip eder."],
      ["claude --resume", "https://code.claude.com/docs", "Eski konuşmayı yeniden açar. Kısa bir iş yeni kesildiyse en iyi seçenek.",
        "Temiz başlar ve yalnızca gerekeni verir. Günler sonra ya da çok uzun bir işten sonra da."],
    ],
    here: "YediCan: ",
    wrong: "Başka neler ters gidebilir?",
    wrongText: "Bu işlerin hepsi gerçek motordan kaydedildi. Birini aç ve olay olay izle. Panel İngilizce.",
    situations: [
      ["waiting_approval", "Bir insanın onayı gerekiyor", "İş, ödeme yapmadan önce durur. Kendin onayla ya da reddet."],
      ["worker_lost_and_resumed", "Çalışan ödeme yaparken ölüyor", "Ödeme aynı anahtarla yeniden gönderilir, alıcı aynı ödeme olduğunu anlayabilir."],
      ["handed_over", "Yeni sürüm kuruluyor", "Eski çalışan adımını bitirip işi devreder. Hiçbir şey iki kez çalışmaz."],
      ["retry_after_failure", "Model cevap vermiyor", "Adım yeniden denenir, bütçeye iki deneme de yazılır."],
      ["budget_exceeded", "Bütçe doluyor", "İş, bütçeyi aşacak adımdan sonra değil, önce durur."],
      ["worker_crash_limit", "Bir adım her çalışanı öldürüyor", "Beş çalışandan sonra iş bırakılır, böylece hepsini birden düşüremez."],
    ],
    all: "Bütün kayıtlı işler, paneldeki haliyle",
    how: "Nasıl çalışıyor?",
    rules: [
      ["Her adım kaydedilir", "Biten adım ve sonucu PostgreSQL’e birlikte yazılır. Kaydedilen adım bir daha çalışmaz."],
      ["Çalışan işi yalnızca ödünç alır", "İş 15 saniyeliğine onundur ve yaşadıkça süreyi uzatır. Ölürse süre dolar, başka bir çalışan devralır."],
      ["Geri dönen çalışan reddedilir", "Belki ölmemiş, yalnızca donmuştur. Her devralmanın yeni bir numarası vardır, eski numarayla yazılan sayılmaz."],
    ],
    once: "Yarıda kalan adım yeniden çalışır, yani adımlar en az bir kez çalışır. Ödeme gibi dışarıdaki bir etkinin tek kez "
      + "olması için alıcının YediCan’ın gönderdiği anahtarı dikkate alması gerekir.",
    tested: ["3.046", "çalışan süreç, Linux ve Windows’ta üç uzun testte öldürüldü.", "Biten hiçbir adım kaybolmadı, hiçbiri iki kez kaydedilmedi."],
    tests: "Bütün ölçümler (İngilizce)",
    name: <>Adı, kedinin yedi canından geliyor. Bu bir portföy projesi. Büyük canlı sistemler için Temporal ya da LangGraph seç.</>,
  },
};

export function aboutPage(lang: Lang): Metadata {
  const { title, lead: description } = WORDS[lang];
  const images = [{ url: `/share-${lang}.png`, width: 1200, height: 630, alt: title }];
  return { title: { absolute: `YediCan: ${title}` }, description, openGraph: { title: `YediCan: ${title}`, description, images } };
}

export function Landing({ lang }: { lang: Lang }) {
  const w = WORDS[lang];
  const number = (n: number) => n.toLocaleString(lang) + w.k;
  return (
    <>
      <header className="hero">
        <div>
          <h1>{w.title}</h1>
          <p>{w.lead}</p>
          <p className="choices">
            <a href="#experiment-title" className="button primary">{w.try}</a>
            <a href={SOURCE} className="button">{w.code}</a>
          </p>
        </div>
        <svg viewBox="0 0 412 300" role="img" aria-label={w.art}>
          {[0, 1, 3, 4, 5, 6].map((i) => <rect key={i} x={i * 60 + 6} width="40" height="300" rx="7" />)}
          <path className="lost" d="M126 160l10 14 10-14 10 14 10-14v133a7 7 0 0 1-7 7h-26a7 7 0 0 1-7-7z" />
        </svg>
      </header>

      <Experiment lang={lang} />

      <section aria-labelledby="real" className="split">
        <div>
          <h2 id="real">{w.real}</h2>
          <p>{w.realText}</p>
          <h3>{w.after}</h3>
          <Bars rows={[[w.with, 242, true], [w.over, 626, false]]} text={number} />
          <p className="small quiet">{w.realNote}</p>
        </div>
        <div className="panel">
          <ol className="timeline">
            {TRIAL.map((parts, i) => (
              <li key={i}>
                <span>{i + 1}. {w.steps[i]}</span>
                <span className="track">
                  {parts.map(([from, to]) => (
                    <span key={from} className={`block${to === CLOSED ? " lost" : ""}`} style={{
                      left: `${((from - 3) / 15) * 100}%`, width: `${((to - from + 1) / 15) * 100}%`,
                      "--c": from <= CLOSED ? "var(--worker-1)" : "var(--worker-2)",
                    } as CSSProperties}>
                      <Icon name={to === CLOSED ? "lost" : "check"} />
                    </span>
                  ))}
                </span>
              </li>
            ))}
          </ol>
          <ul className="legend">
            <li><i style={{ "--c": "var(--worker-1)" } as CSSProperties} />{w.first}</li>
            <li><i style={{ "--c": "var(--worker-2)" } as CSSProperties} />{w.second}</li>
          </ul>
        </div>
      </section>

      <section aria-labelledby="why" className="split">
        <div>
          <h2 id="why">{w.why}</h2>
          <p>{w.whyText}</p>
          <ul className="points">{w.more.map((m) => <li key={m}>{m}</li>)}</ul>
          <p>{w.price}</p>
          <p><a href={`${SOURCE}/blob/main/docs/adr/0010-assistant.md`}>{w.measured}</a></p>
        </div>
        <div className="panel">
          <h3>{w.lookup}</h3>
          {LOOKUPS.map(([n, md, us]) => (
            <div key={n} className="lookup">
              <h4>{w.steps_(n)}</h4>
              <Bars rows={[["YediCan", us, true], [w.md, md, false]]} text={number} longest={58.5} />
            </div>
          ))}
          <p className="small quiet">{w.lookupNote}</p>
        </div>
      </section>

      <section aria-labelledby="rivals">
        <h2 id="rivals">{w.rivals}</h2>
        <p className="quiet">{w.rivalsText}</p>
        <ul className="rivals">
          {w.others.map(([name, link, text, here]) => (
            <li key={name}>
              <h3><a href={link}>{name}</a></h3>
              <p>{text}</p>
              <p><strong>{w.here}</strong>{here}</p>
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="use" className="split">
        <div>
          <h2 id="use">{w.use}</h2>
          <ol className="use">
            {w.useSteps.map((step, i) => <li key={i}>{step}{i === 1 && <pre tabIndex={0}>{CONNECT}</pre>}</li>)}
          </ol>
        </div>
        <div>
          <h2>{w.data}</h2>
          <p>{w.dataText}</p>
          <p>{w.dataLimit}</p>
        </div>
      </section>

      <section aria-labelledby="situations">
        <h2 id="situations">{w.wrong}</h2>
        <p className="quiet">{w.wrongText}</p>
        <ul className="situations">
          {w.situations.map(([scenario, title, text]) => (
            <li key={scenario}>
              <Link href={`/demo/runs/${RECORDINGS.find((r) => r.scenario === scenario)!.final.run.id}`}>{title}</Link>
              <p>{text}</p>
            </li>
          ))}
        </ul>
        <p><Link href="/demo/runs">{w.all}</Link></p>
      </section>

      <section aria-labelledby="how">
        <h2 id="how">{w.how}</h2>
        <ol className="how">{w.rules.map(([title, text]) => <li key={title}><h3>{title}</h3><p>{text}</p></li>)}</ol>
        <p>{w.once}</p>
      </section>

      <section className="tested">
        <strong>{w.tested[0]}</strong>
        <p>{w.tested[1]} {w.tested[2]} <a href={`${SOURCE}#crash-test`}>{w.tests}</a></p>
      </section>

      <footer className="foot">
        <p className="quiet">{w.name} <a href={SOURCE}>GitHub</a></p>
      </footer>
    </>
  );
}

function Bars({ rows, text, longest = Math.max(...rows.map((r) => r[1])) }: {
  rows: [name: ReactNode, value: number, ours: boolean][]; text: (n: number) => string; longest?: number;
}) {
  return (
    <dl className="compare">
      {rows.map(([name, value, ours], i) => (
        <div key={i}>
          <dt>{name}</dt>
          <dd><span className={ours ? "bar" : "bar other"} style={{ width: `${(value / longest) * 100}%` }} />{text(value)}</dd>
        </div>
      ))}
    </dl>
  );
}
