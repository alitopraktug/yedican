import type { Step } from "./types.ts";

export type Lang = "en" | "tr";

/** `words`: what the model decided to do, then what the tools do. */
function stepName(step: Step, words: { decided: Record<string, string>; answers: string; run: string; file: (tool: string, name: string) => string }) {
  const { name = "" } = step.input as { name?: string };
  const output = step.output as { tool?: string } | null;
  switch (step.name) {
    case "agent": return words.decided[output?.tool ?? ""] ?? words.answers;
    case "run_python": return words.run;
    case "read_file": case "save_file": return words.file(step.name, name);
    default: return step.name;
  }
}

function inWords(ms: number, minute: (n: number) => string, second: (n: number) => string): string {
  const s = Math.round(ms / 1000);
  return [s >= 60 && minute(Math.floor(s / 60)), s % 60 > 0 && second(s % 60)].filter(Boolean).join(" ") || second(0);
}

const en = {
  title: "Try it: kill the worker",
  goal: "The agent’s goal: add up sales.csv by region and save the totals as report.md.",
  pause: "Pause", goOn: "Go on", start: "Start the agent", again: "Start again", kill: "Kill worker-a",
  dead: "worker-a is dead", legend: "Legend", person: "waiting for a person", unnoticed: "nobody has noticed yet",
  nothing: "Nothing went wrong this time. Start again and kill the worker, at any step you like.",
  honest: (speed: number, model: string) => `Shown ${speed} times faster. These are recordings: ${model} worked on the goal on `
    + "four processor cores, and then a real worker process was killed once in each step. Your click picks the recording for "
    + "the step on screen.",
  ready: "An agent will work for about two minutes. Kill its worker whenever you like.",
  finished: "Finished without a crash.", finishedAnyway: "Finished, in spite of the crash.",
  deadNow: "worker-a is dead. Another worker may take over when its lease ends.",
  picksUp: "worker-a picks up the run.",
  waits: (name: string) => `${name}: waits until a person has agreed. No worker is kept busy.`,
  works: (worker: string, n: number, of: number, again: boolean, name: string) =>
    `${worker} works on step ${n} of ${of}${again ? " again" : ""}: ${name}`,
  nothingKept: "Nothing was finished yet, so nothing could be saved.",
  kept: (n: number, step: string) => `${n} finished ${n === 1 ? "step was" : "steps were"} kept. Only “${step}” ran again.`,
  withUs: "With YediCan", over: "Starting over at once",
  spared: (tokens: string, ms: number) => `The model did not have to read and write ${tokens} tokens again, and `
    + `${inWords(ms, (n) => `${n} minute${n === 1 ? "" : "s"}`, (n) => `${n} second${n === 1 ? "" : "s"}`)} of work were not repeated.`,
  slower: "Starting over would have been faster here: another worker waits up to 15 seconds before it takes over, to be sure "
    + "that the first one is dead.",
  events: "Look at every event of this run",
  calculated: "The second time is calculated: until the crash, plus the whole run once more.",
  step: (step: Step) => stepName(step, {
    decided: { read_file: "Model asks for the file", run_python: "Model writes a script", save_file: "Model writes the report" },
    answers: "Model answers", run: "Run the script", file: (tool, name) => `${tool === "read_file" ? "Read" : "Save"} ${name}`,
  }),
};

const tr: typeof en = {
  title: "Dene: çalışanı öldür",
  goal: "Ajanın görevi: sales.csv dosyasındaki satışları bölgelere göre toplayıp report.md olarak kaydetmek.",
  pause: "Duraklat", goOn: "Sürdür", start: "Ajanı başlat", again: "Yeniden başlat", kill: "worker-a’yı öldür",
  dead: "worker-a öldü", legend: "Renkler", person: "insan onayı bekliyor", unnoticed: "henüz kimse fark etmedi",
  nothing: "Bu kez hiçbir sorun çıkmadı. Yeniden başlat ve istediğin adımda çalışanı öldür.",
  honest: (speed, model) => `${speed} kat hızlı gösteriliyor. Bunlar kayıt: ${model} modeli bu görevi dört işlemci çekirdeğinde `
    + "yaptı, sonra her adımda bir kez gerçek bir çalışan süreç öldürüldü. Tıkladığında ekrandaki adımın kaydı oynatılıyor.",
  ready: "Bir ajan yaklaşık iki dakika çalışacak. İstediğin anda çalışanını öldür.",
  finished: "Çökme olmadan bitti.", finishedAnyway: "Çökmeye rağmen bitti.",
  deadNow: "worker-a öldü. Süresi dolunca işi başka bir çalışan devralabilir.",
  picksUp: "worker-a işi alıyor.",
  waits: (name) => `${name}: bir insanın onayını bekliyor. Bu sırada hiçbir çalışan meşgul değil.`,
  works: (worker, n, of, again, name) => `${worker}, ${of} adımdan ${n}. adımda${again ? " (yeniden)" : ""}: ${name}`,
  nothingKept: "Henüz biten adım yoktu, bu yüzden kurtarılacak bir şey de yoktu.",
  kept: (n, step) => `Biten ${n} adım korundu. Yalnızca “${step}” yeniden çalıştı.`,
  withUs: "YediCan ile", over: "Hemen baştan başlasa",
  spared: (tokens, ms) => `Model ${tokens} tokenı yeniden okuyup yazmadı ve ${inWords(ms, (n) => `${n} dakika`, (n) => `${n} saniye`)}`
    + "lik iş tekrarlanmadı.",
  slower: "Burada baştan başlamak daha hızlı olurdu: Devralacak çalışan, ilkinin gerçekten öldüğünden emin olmak için 15 "
    + "saniyeye kadar bekliyor.",
  events: "Bu işin bütün olaylarına bak (İngilizce)",
  calculated: "İkinci süre hesaplandı: çökmeye kadar geçen süre, artı işin tamamı bir kez daha.",
  step: (step) => stepName(step, {
    decided: { read_file: "Model dosyayı istiyor", run_python: "Model kod yazıyor", save_file: "Model raporu yazıyor" },
    answers: "Model cevap veriyor", run: "Kodu çalıştır",
    file: (tool, name) => `${name} ${tool === "read_file" ? "oku" : "kaydet"}`,
  }),
};

export const WORDS = { en, tr };
