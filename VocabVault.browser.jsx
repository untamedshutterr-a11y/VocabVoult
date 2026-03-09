const { useState, useEffect, useCallback, useRef } = React;

if (!window.storage) {
  window.storage = {
    async get(key) {
      const value = window.localStorage.getItem(key);
      return value == null ? null : { value };
    },
    async set(key, value) {
      window.localStorage.setItem(key, value);
    },
  };
}

// ─── STORAGE ────────────────────────────────────────────────────────
const WORDS_KEY = "vv3-words";
const QUIZ_KEY  = "vv3-quiz";
const load = async k => { try { const r = await window.storage.get(k); return r ? JSON.parse(r.value) : []; } catch { return []; } };
const save = async (k,v) => { try { await window.storage.set(k, JSON.stringify(v)); } catch {} };

// ─── PHONETICS (free dict api, best-effort) ─────────────────────────
async function getPhonetics(word) {
  try {
    const r = await fetch(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word.toLowerCase().trim())}`);
    if (!r.ok) return null;
    const d = await r.json();
    const e = d[0];
    return {
      text: e?.phonetics?.find(p=>p.text)?.text || e?.phonetic || "",
      audio: e?.phonetics?.find(p=>p.audio?.startsWith("http"))?.audio || e?.phonetics?.find(p=>p.audio)?.audio || ""
    };
  } catch { return null; }
}

// ─── CLAUDE BACKEND ─────────────────────────────────────────────────
const SYSTEM_DICT = `You are a precise lexicographer. Return ONLY raw JSON — no markdown fences, no explanation, no preamble, no trailing text. Output must be parseable by JSON.parse() immediately. Use this exact schema:
{"word":string,"partOfSpeech":string,"ipaPhonetic":string,"meanings":[{"partOfSpeech":string,"definitions":[{"definition":string,"example":string}],"synonyms":[string],"antonyms":[string]}],"etymology":string,"mnemonic":string,"usageTip":string,"difficultyLevel":"easy"|"medium"|"hard"|"advanced","wordFamily":[string]}`;

const SYSTEM_QUIZ = `You are a vocabulary quiz designer. Return ONLY a raw JSON array — no markdown fences, no explanation. Must be parseable by JSON.parse(). Each element: {"type":"word-to-def"|"def-to-word"|"fill-blank"|"synonym","prompt":string,"answer":string,"options":[string,string,string,string],"explanation":string}. Rules: exactly 4 options each including the answer, shuffled. Spread types evenly. Make distractors plausible.`;

async function callClaude(systemPrompt, userMsg) {
  const res = await fetch("/api/anthropic", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "claude-sonnet-4-20250514",
      max_tokens: 1200,
      system: systemPrompt,
      messages: [{ role: "user", content: userMsg }]
    })
  });
  if (!res.ok) {
    const err = await res.json().catch(() => null);
    throw new Error(err?.error || `HTTP ${res.status}`);
  }
  const data = await res.json();
  let text = data.content.map(b => b.text || "").join("").trim();
  // Strip any accidental markdown fences
  text = text.replace(/^```[a-z]*\n?/i, "").replace(/\n?```$/i, "").trim();
  // Extract JSON if there's surrounding text
  const jsonStart = text.indexOf("{") !== -1 ? Math.min(
    text.indexOf("{") === -1 ? Infinity : text.indexOf("{"),
    text.indexOf("[") === -1 ? Infinity : text.indexOf("[")
  ) : text.indexOf("[");
  const jsonEnd = text.lastIndexOf("}") !== -1 ? Math.max(
    text.lastIndexOf("}"),
    text.lastIndexOf("]")
  ) : text.lastIndexOf("]");
  if (jsonStart !== Infinity && jsonStart !== -1 && jsonEnd !== -1) {
    text = text.slice(jsonStart, jsonEnd + 1);
  }
  return JSON.parse(text);
}

async function lookupWord(word) {
  try {
    return await callClaude(SYSTEM_DICT, `Define the English word or phrase: "${word}". If it's a derived form (e.g. plural, gerund, comparative, suffix-derived), define it fully in its own right.`);
  } catch (e) {
    // Retry with simpler prompt
    try {
      return await callClaude(SYSTEM_DICT, `Give a complete dictionary entry for: "${word}"`);
    } catch (retryError) {
      try {
        return await lookupWordFallback(word);
      } catch {
        throw new Error(retryError?.message || e?.message || "lookup_failed");
      }
    }
  }
}

async function buildQuiz(words, n) {
  try {
    return await callClaude(SYSTEM_QUIZ,
      `Create ${n} varied quiz questions from these words: ${JSON.stringify(words.map(w=>({word:w.word,def:w.shortDef,pos:w.partOfSpeech})))}`
    );
  } catch {
    return buildLocalQuiz(words, n);
  }
}

function humanizeError(error, fallback) {
  if (error?.message === "missing_api_key") {
    return "Set ANTHROPIC_API_KEY and restart the local server.";
  }
  if (error?.message === "anthropic_request_failed") {
    return "Anthropic request failed. Check the API key and network, then try again.";
  }
  return fallback;
}

function inferDifficulty(word) {
  const len = (word || "").trim().length;
  if (len <= 5) return "easy";
  if (len <= 8) return "medium";
  if (len <= 11) return "hard";
  return "advanced";
}

function normalizeDictionaryEntry(entry) {
  const meanings = (entry?.meanings || []).map((meaning) => ({
    partOfSpeech: meaning.partOfSpeech || "",
    definitions: (meaning.definitions || []).slice(0, 3).map((definition) => ({
      definition: definition.definition || "",
      example: definition.example || "",
    })),
    synonyms: Array.from(new Set([
      ...(meaning.synonyms || []),
      ...(meaning.definitions || []).flatMap((definition) => definition.synonyms || []),
    ])).slice(0, 8),
    antonyms: Array.from(new Set([
      ...(meaning.antonyms || []),
      ...(meaning.definitions || []).flatMap((definition) => definition.antonyms || []),
    ])).slice(0, 8),
  })).filter((meaning) => meaning.definitions.length > 0);

  const primaryMeaning = meanings[0];
  const word = entry?.word || "";
  const example = primaryMeaning?.definitions?.find((definition) => definition.example)?.example || "";

  return {
    word,
    partOfSpeech: primaryMeaning?.partOfSpeech || "",
    ipaPhonetic: entry?.phonetic || entry?.phonetics?.find((item) => item.text)?.text || "",
    meanings,
    etymology: entry?.origin || "",
    mnemonic: "",
    usageTip: example || "Review this word in context and reuse it in your own sentence.",
    difficultyLevel: inferDifficulty(word),
    wordFamily: [],
  };
}

async function lookupWordFallback(word) {
  const response = await fetch(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word.toLowerCase().trim())}`);
  if (!response.ok) throw new Error("lookup_failed");
  const data = await response.json();
  if (!Array.isArray(data) || !data[0]) throw new Error("lookup_failed");
  return normalizeDictionaryEntry(data[0]);
}

function shuffle(items) {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function unique(items) {
  return Array.from(new Set(items.filter(Boolean)));
}

function buildOptions(answer, distractors) {
  const options = unique([answer, ...distractors]).slice(0, 4);
  return options.length === 4 ? shuffle(options) : null;
}

function buildLocalQuiz(words, n) {
  const pool = words.filter((word) => word.word && word.shortDef);
  const maxQuestions = Math.min(n, pool.length * 2);
  const questions = [];
  const types = ["word-to-def", "def-to-word", "fill-blank", "synonym"];
  let attempts = 0;

  while (questions.length < maxQuestions && attempts < maxQuestions * 8) {
    const entry = pool[attempts % pool.length];
    const others = shuffle(pool.filter((word) => word.word !== entry.word));
    const type = types[attempts % types.length];
    let question = null;

    if (type === "word-to-def") {
      const options = buildOptions(entry.shortDef, others.map((word) => word.shortDef));
      if (options) {
        question = {
          type,
          prompt: `What is the best definition of "${entry.word}"?`,
          answer: entry.shortDef,
          options,
          explanation: `${entry.word} means: ${entry.shortDef}`,
        };
      }
    } else if (type === "def-to-word") {
      const options = buildOptions(entry.word, others.map((word) => word.word));
      if (options) {
        question = {
          type,
          prompt: entry.shortDef,
          answer: entry.word,
          options,
          explanation: `${entry.word} matches this definition.`,
        };
      }
    } else if (type === "fill-blank") {
      const options = buildOptions(entry.word, others.map((word) => word.word));
      if (options) {
        question = {
          type,
          prompt: `The word that matches this clue is ____: ${entry.shortDef}`,
          answer: entry.word,
          options,
          explanation: `"${entry.word}" is the best fit for this clue.`,
        };
      }
    } else {
      const synonym = entry.data?.meanings?.flatMap((meaning) => meaning.synonyms || []).find(Boolean);
      const options = buildOptions(entry.word, others.map((word) => word.word));
      if (synonym && options) {
        question = {
          type,
          prompt: `Which saved word is closest in meaning to "${synonym}"?`,
          answer: entry.word,
          options,
          explanation: `${entry.word} is the closest match to "${synonym}".`,
        };
      }
    }

    attempts += 1;
    if (question) questions.push(question);
  }

  return questions;
}

// ─── ANIMATED BACKGROUND ────────────────────────────────────────────
function AuroraCanvas() {
  const ref = useRef(null);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas.getContext("2d");
    let W, H, raf;
    const orbs = Array.from({length:5}, (_,i)=>({
      x: Math.random(), y: Math.random(),
      vx: (Math.random()-.5)*.0003, vy: (Math.random()-.5)*.0003,
      r: 280+i*60,
      hue: [210,190,230,170,250][i],
      sat: [60,50,55,45,65][i],
      alpha: [.04,.035,.03,.04,.025][i]
    }));
    const particles = Array.from({length:55}, ()=>({
      x: Math.random(), y: Math.random(),
      vx: (Math.random()-.5)*.00015, vy: (Math.random()-.5)*.00015,
      r: Math.random()*1.2+.3,
      alpha: Math.random()*.35+.05
    }));

    const resize = () => {
      W = canvas.width  = canvas.offsetWidth;
      H = canvas.height = canvas.offsetHeight;
    };
    resize();
    window.addEventListener("resize", resize);

    const draw = () => {
      ctx.clearRect(0,0,W,H);
      // Orbs
      orbs.forEach(o => {
        o.x = (o.x+o.vx+1)%1; o.y = (o.y+o.vy+1)%1;
        const g = ctx.createRadialGradient(o.x*W, o.y*H, 0, o.x*W, o.y*H, o.r);
        g.addColorStop(0, `hsla(${o.hue},${o.sat}%,60%,${o.alpha})`);
        g.addColorStop(1, "transparent");
        ctx.fillStyle = g; ctx.fillRect(0,0,W,H);
      });
      // Grid lines (very subtle)
      ctx.strokeStyle = "rgba(120,140,200,0.025)"; ctx.lineWidth = .5;
      const step = 80;
      for(let x=0;x<W;x+=step){ctx.beginPath();ctx.moveTo(x,0);ctx.lineTo(x,H);ctx.stroke();}
      for(let y=0;y<H;y+=step){ctx.beginPath();ctx.moveTo(0,y);ctx.lineTo(W,y);ctx.stroke();}
      // Particles
      particles.forEach(p => {
        p.x=(p.x+p.vx+1)%1; p.y=(p.y+p.vy+1)%1;
        ctx.beginPath();
        ctx.arc(p.x*W, p.y*H, p.r, 0, Math.PI*2);
        ctx.fillStyle = `rgba(160,190,255,${p.alpha})`;
        ctx.fill();
      });
      raf = requestAnimationFrame(draw);
    };
    draw();
    return () => { cancelAnimationFrame(raf); window.removeEventListener("resize",resize); };
  }, []);
  return <canvas ref={ref} style={{position:"fixed",inset:0,width:"100%",height:"100%",pointerEvents:"none",zIndex:0}} />;
}

// ─── TYPING ANIMATION ───────────────────────────────────────────────
function AnimatedWord({ word }) {
  const [shown, setShown] = useState(0);
  useEffect(() => { setShown(0); const t = setInterval(() => setShown(s => { if(s>=word.length){clearInterval(t);return s;} return s+1; }), 38); return ()=>clearInterval(t); }, [word]);
  return (
    <span>
      {word.split("").map((ch,i) => (
        <span key={i} style={{ opacity: i<shown?1:0, transform: i<shown?"translateY(0)":"translateY(8px)", display:"inline-block", transition:"opacity .18s, transform .18s", transitionDelay:`${i*30}ms` }}>
          {ch==" "?"\u00a0":ch}
        </span>
      ))}
    </span>
  );
}

// ─── CSS ─────────────────────────────────────────────────────────────
const CSS = `
@import url('https://fonts.googleapis.com/css2?family=Fraunces:ital,opsz,wght@0,9..144,300;0,9..144,600;0,9..144,700;1,9..144,300;1,9..144,400&family=Outfit:wght@300;400;500;600&display=swap');

*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
:root {
  --bg: #080c12;
  --s1: #0d1219;
  --s2: #111820;
  --s3: #161e28;
  --border: rgba(100,140,200,0.1);
  --border-hi: rgba(100,160,255,0.25);
  --accent: #5b9cf6;
  --accent2: #7eb8f7;
  --accent-dim: rgba(91,156,246,0.12);
  --accent-glow: rgba(91,156,246,0.2);
  --text: #e8edf5;
  --text-dim: #8897b0;
  --text-muted: #3d4d63;
  --green: #4ecb7a;
  --red: #e06c75;
  --amber: #e5c07b;
  --purple: #c678dd;
  --r: 12px;
}
body, #root { min-height: 100vh; background: var(--bg); }

.app { min-height: 100vh; background: var(--bg); color: var(--text);
  font-family: 'Outfit', sans-serif; font-size: 15px; font-weight: 400; line-height: 1.65; }

.wrap { max-width: 780px; margin: 0 auto; padding: 0 22px 80px; position: relative; z-index: 1; }

/* ─ HEADER ─ */
.hdr { padding: 40px 0 0; margin-bottom: 10px; }
.hdr-row { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 12px; margin-bottom: 28px; }
.logo { display: flex; flex-direction: column; gap: 1px; }
.logo-name { font-family: 'Fraunces', serif; font-size: 28px; font-weight: 700; color: var(--text);
  background: linear-gradient(135deg, #e8edf5 0%, #8bb8ff 100%);
  -webkit-background-clip: text; -webkit-text-fill-color: transparent; background-clip: text; }
.stat-chips { display: flex; gap: 8px; flex-wrap: wrap; }
.stat-chip { background: var(--s2); border: 1px solid var(--border); border-radius: 20px;
  padding: 5px 14px; font-size: 12px; color: var(--text-dim); }
.stat-chip strong { color: var(--accent); font-weight: 600; }

/* ─ TABS ─ */
.tabs { display: flex; gap: 0; position: relative; margin-bottom: 32px; }
.tabs::after { content:''; position:absolute; bottom:0; left:0; right:0; height:1px; background:var(--border); }
.tab { padding: 11px 22px; background: none; border: none; border-bottom: 2px solid transparent;
  margin-bottom: -1px; position: relative; z-index: 1; color: var(--text-muted);
  font-family: 'Outfit', sans-serif; font-size: 13.5px; font-weight: 500; cursor: pointer;
  transition: color .2s; display: flex; align-items: center; gap: 7px; }
.tab:hover { color: var(--text-dim); }
.tab.on { color: var(--accent); border-bottom-color: var(--accent); }
.tab-n { background: var(--accent-dim); color: var(--accent); border-radius: 9px;
  padding: 1px 7px; font-size: 11px; font-weight: 600; }

/* ─ SEARCH ─ */
.search-wrap { display: flex; gap: 10px; margin-bottom: 28px; }
.search-field { flex: 1; display: flex; align-items: center; background: var(--s1);
  border: 1px solid var(--border); border-radius: var(--r); overflow: hidden;
  transition: border-color .25s, box-shadow .25s; }
.search-field:focus-within { border-color: var(--border-hi); box-shadow: 0 0 0 3px var(--accent-glow), 0 0 24px rgba(91,156,246,0.08); }
.search-ico { padding: 0 15px; color: var(--text-muted); font-size: 17px; flex-shrink: 0; }
.search-in { flex: 1; background: none; border: none; outline: none; padding: 14px 0;
  font-family: 'Outfit', sans-serif; font-size: 17px; font-weight: 300; color: var(--text); }
.search-in::placeholder { color: var(--text-muted); font-style: italic; }
.clr { background: none; border: none; color: var(--text-muted); cursor: pointer;
  padding: 0 14px; font-size: 20px; transition: color .15s; }
.clr:hover { color: var(--text); }
.go-btn { background: var(--accent); color: #06090f; border: none; border-radius: var(--r);
  padding: 0 26px; font-family: 'Outfit', sans-serif; font-size: 14px; font-weight: 600;
  cursor: pointer; white-space: nowrap; transition: all .2s;
  box-shadow: 0 2px 16px rgba(91,156,246,0.3); }
.go-btn:hover { background: var(--accent2); transform: translateY(-1px); box-shadow: 0 4px 24px rgba(91,156,246,0.4); }
.go-btn:active { transform: translateY(0); }
.go-btn:disabled { background: var(--s3); color: var(--text-muted); cursor: not-allowed; transform: none; box-shadow: none; }

/* ─ SKELETON LOADER ─ */
.skel { border-radius: var(--r); background: linear-gradient(90deg, var(--s2) 25%, var(--s3) 50%, var(--s2) 75%);
  background-size: 200% 100%; animation: shimmer 1.4s infinite; }
@keyframes shimmer { 0%{background-position:200% 0} 100%{background-position:-200% 0} }
.skel-card { background: var(--s1); border: 1px solid var(--border); border-radius: 16px; padding: 28px; margin-bottom: 16px; }
.skel-row { display: flex; gap: 12px; align-items: flex-end; margin-bottom: 18px; }
.skel-line { height: 14px; border-radius: 6px; }

/* ─ ERROR ─ */
.err { background: rgba(224,108,117,0.07); border: 1px solid rgba(224,108,117,0.2);
  border-radius: var(--r); padding: 14px 18px; color: #e8909a; font-size: 14px;
  margin-bottom: 20px; display: flex; align-items: center; gap: 10px; animation: fadeUp .3s ease; }

/* ─ WORD CARD ─ */
@keyframes fadeUp { from{opacity:0;transform:translateY(16px)} to{opacity:1;transform:translateY(0)} }
@keyframes fadeIn { from{opacity:0} to{opacity:1} }
.wcard { background: var(--s1); border: 1px solid var(--border); border-radius: 16px;
  overflow: hidden; margin-bottom: 16px; animation: fadeUp .35s cubic-bezier(.22,1,.36,1); position: relative; }
.wcard::before { content:''; position:absolute; top:0;left:0;right:0; height:1px;
  background: linear-gradient(90deg, transparent, var(--accent-glow), transparent); }

.wcard-hero { padding: 28px 28px 22px; }
.wcard-top { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 10px; }
.w-name { font-family: 'Fraunces', serif; font-size: 44px; font-weight: 600; color: var(--text);
  line-height: 1; letter-spacing: -1.5px; }
.w-right { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; padding-top: 6px; }
.diff-badge { padding: 4px 11px; border-radius: 6px; font-size: 11px; font-weight: 600;
  text-transform: uppercase; letter-spacing: 1px; }
.d-easy { background:rgba(78,203,122,.1); color:#4ecb7a; border:1px solid rgba(78,203,122,.2); }
.d-medium { background:rgba(229,192,123,.1); color:#e5c07b; border:1px solid rgba(229,192,123,.2); }
.d-hard { background:rgba(224,108,117,.1); color:#e06c75; border:1px solid rgba(224,108,117,.2); }
.d-advanced { background:rgba(198,120,221,.1); color:#c678dd; border:1px solid rgba(198,120,221,.2); }

.w-meta { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 12px; }
.w-ipa { font-family: 'Fraunces', serif; font-style: italic; color: var(--accent); font-size: 19px; }
.pos-tag { background: var(--s2); border: 1px solid var(--border); border-radius: 6px;
  padding: 3px 10px; font-size: 11.5px; color: var(--text-dim); text-transform: uppercase; letter-spacing: .8px; }
.play-btn { background: var(--accent-dim); border: 1px solid var(--border-hi); color: var(--accent);
  padding: 5px 13px; border-radius: 7px; font-size: 12px; cursor: pointer; font-family:'Outfit',sans-serif;
  font-weight: 500; transition: all .2s; display:flex;align-items:center;gap:5px; }
.play-btn:hover { background: rgba(91,156,246,.22); }
.w-family { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
.wf-lbl { font-size: 12px; color: var(--text-muted); }
.wf-chip { background: var(--s2); border: 1px solid var(--border); border-radius: 5px;
  padding: 2px 9px; font-size: 12px; color: var(--text-dim); cursor: pointer; transition: all .15s; }
.wf-chip:hover { border-color: var(--border-hi); color: var(--accent); }

.save-btn { border: none; border-radius: 8px; padding: 9px 20px; font-family: 'Outfit', sans-serif;
  font-size: 13px; font-weight: 600; cursor: pointer; transition: all .2s; white-space: nowrap;
  background: var(--accent); color: #06090f; box-shadow: 0 2px 12px rgba(91,156,246,.25); }
.save-btn:hover { background: var(--accent2); transform: translateY(-1px); }
.save-btn.saved { background: rgba(78,203,122,.1); color: var(--green); border: 1px solid rgba(78,203,122,.25); box-shadow:none; }
.save-btn.saved:hover { background: rgba(78,203,122,.18); transform: none; }

/* ─ INNER TABS ─ */
.inner-tabs { display: flex; background: var(--s2); border-top: 1px solid var(--border); padding: 0 28px; }
.inner-tab { padding: 10px 16px; background: none; border: none; border-bottom: 2px solid transparent;
  margin-bottom: -1px; color: var(--text-muted); font-family: 'Outfit', sans-serif; font-size: 13px;
  font-weight: 500; cursor: pointer; transition: all .15s; }
.inner-tab:hover { color: var(--text-dim); }
.inner-tab.on { color: var(--accent); border-bottom-color: var(--accent); }
.card-body { padding: 24px 28px; }

/* ─ DEFS ─ */
.mb + .mb { margin-top: 22px; padding-top: 22px; border-top: 1px solid var(--border); }
.pos-head { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 1.5px;
  color: var(--text-muted); margin-bottom: 13px; display: flex; align-items: center; gap: 9px; }
.pos-head::after { content:''; flex:1; height:1px; background: var(--border); }
.def-list { display: flex; flex-direction: column; gap: 13px; }
.def-row { display: flex; gap: 10px; }
.def-num { color: var(--accent); font-size: 12px; font-weight: 600; min-width: 16px; padding-top: 3px; flex-shrink:0; }
.def-txt { font-size: 15px; color: #ccd5e5; line-height: 1.65; }
.def-ex { margin-top: 5px; font-size: 13.5px; color: var(--text-muted); font-style: italic; }
.def-ex::before{content:'"'} .def-ex::after{content:'"'}
.sa-row { display: flex; gap: 14px; margin-top: 14px; flex-wrap: wrap; }
.sa-grp { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.sa-lbl { font-size: 12px; color: var(--text-muted); }
.syn-chip { background:rgba(91,156,246,.1);border:1px solid rgba(91,156,246,.2);color:var(--accent);
  padding:2px 9px;border-radius:5px;font-size:12px;cursor:pointer;transition:background .15s;font-family:'Outfit',sans-serif; }
.syn-chip:hover { background:rgba(91,156,246,.2); }
.ant-chip { background:rgba(224,108,117,.07);border:1px solid rgba(224,108,117,.2);color:#e06c75;
  padding:2px 9px;border-radius:5px;font-size:12px;cursor:pointer;font-family:'Outfit',sans-serif; }

/* ─ INSIGHTS ─ */
.ins-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
@media(max-width:500px){.ins-grid{grid-template-columns:1fr}}
.ins-card { background: var(--s2); border: 1px solid var(--border); border-radius: var(--r); padding: 16px; transition: border-color .2s; }
.ins-card:hover { border-color: var(--border-hi); }
.ins-card.span2 { grid-column: 1/-1; background: rgba(91,156,246,.04); border-color: rgba(91,156,246,.18); }
.ins-ico { font-size: 18px; margin-bottom: 6px; }
.ins-lbl { font-size: 11px; text-transform: uppercase; letter-spacing: 1px; color: var(--text-muted); font-weight: 600; margin-bottom: 7px; }
.ins-val { font-size: 14px; color: var(--text-dim); line-height: 1.6; }
.ins-card.span2 .ins-val { color: var(--text); font-size: 15px; font-style: italic; }

/* ─ MY WORDS ─ */
.toolbar { display: flex; gap: 10px; margin-bottom: 18px; flex-wrap: wrap; }
.filter-in { flex:1; min-width:160px; background:var(--s1); border:1px solid var(--border);
  border-radius:var(--r); padding:10px 14px; font-family:'Outfit',sans-serif; font-size:14px;
  color:var(--text); outline:none; transition:border-color .2s; }
.filter-in::placeholder { color:var(--text-muted); font-style:italic; }
.filter-in:focus { border-color:var(--border-hi); }
.sort-sel { background:var(--s1); border:1px solid var(--border); border-radius:var(--r);
  padding:10px 14px; font-family:'Outfit',sans-serif; font-size:13px; color:var(--text-dim); outline:none; cursor:pointer; }

.words-list { display:flex; flex-direction:column; gap:8px; }
.w-item { background:var(--s1); border:1px solid var(--border); border-radius:var(--r);
  padding:14px 18px; display:flex; align-items:center; gap:14px; cursor:pointer;
  transition:all .2s; animation: fadeIn .3s ease; }
.w-item:hover { border-color:var(--border-hi); background:var(--s2); transform:translateX(4px);
  box-shadow:0 4px 20px rgba(0,0,0,.25); }
.wi-word { font-family:'Fraunces',serif; font-size:21px; font-weight:300; color:var(--text); min-width:140px; flex-shrink:0; }
.wi-mid { flex:1; min-width:0; }
.wi-def { font-size:13px; color:var(--text-muted); font-style:italic; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.wi-tags { display:flex; gap:5px; margin-top:4px; flex-wrap:wrap; }
.wi-tag { font-size:10.5px; padding:2px 7px; border-radius:4px; font-weight:500; border:1px solid transparent; }
.t-pos { background:var(--s2); color:var(--text-muted); border-color:var(--border); }
.wi-date { font-size:11px; color:var(--text-muted); flex-shrink:0; white-space:nowrap; }
.del-btn { background:none; border:none; color:var(--text-muted); cursor:pointer;
  font-size:19px; padding:4px; border-radius:4px; transition:color .2s; flex-shrink:0; }
.del-btn:hover { color:var(--red); }

.empty { text-align:center; padding:64px 20px; color:var(--text-muted); }
.empty-ico { font-size:46px; margin-bottom:14px; opacity:.4; }
.empty-msg { font-size:15.5px; font-style:italic; line-height:1.7; }

/* ─ MODAL ─ */
.overlay { position:fixed; inset:0; background:rgba(4,7,12,.85); z-index:300;
  display:flex; align-items:center; justify-content:center; padding:20px;
  backdrop-filter:blur(8px); animation:fadeIn .2s ease; }
.modal { background:#0d1219; border:1px solid var(--border-hi); border-radius:18px;
  width:100%; max-width:700px; max-height:88vh; overflow-y:auto; position:relative;
  animation:fadeUp .3s cubic-bezier(.22,1,.36,1); }
.modal-x { position:absolute; top:14px; right:14px; background:var(--s2);
  border:1px solid var(--border); border-radius:7px; color:var(--text-dim);
  font-size:13px; cursor:pointer; padding:5px 12px; font-family:'Outfit',sans-serif;
  font-weight:500; transition:all .2s; z-index:10; }
.modal-x:hover { color:var(--text); border-color:var(--border-hi); }

/* ─ QUIZ ─ */
.quiz-land { text-align:center; padding:24px 12px; }
.quiz-hero { font-family:'Fraunces',serif; font-size:40px; font-weight:300; color:var(--text);
  margin-bottom:8px; letter-spacing:-1px; }
.quiz-sub { color:var(--text-muted); font-size:15px; font-style:italic; margin-bottom:36px; }
.quiz-setup { background:var(--s1); border:1px solid var(--border); border-radius:14px;
  padding:26px; margin-bottom:26px; text-align:left; }
.qs-lbl { font-size:11px; text-transform:uppercase; letter-spacing:1px; color:var(--text-muted); font-weight:600; margin-bottom:13px; }
.q-pills { display:flex; gap:8px; flex-wrap:wrap; }
.q-pill { background:var(--s2); border:1px solid var(--border); border-radius:8px;
  padding:10px 22px; font-family:'Outfit',sans-serif; font-size:16px; font-weight:500;
  color:var(--text-dim); cursor:pointer; transition:all .2s; }
.q-pill:hover { border-color:var(--border-hi); color:var(--accent); }
.q-pill.on { background:var(--accent-dim); border-color:var(--border-hi); color:var(--accent); }
.start-btn { background:var(--accent); color:#06090f; border:none; border-radius:10px;
  padding:15px 48px; font-family:'Fraunces',serif; font-size:21px; font-weight:600;
  cursor:pointer; transition:all .25s; box-shadow:0 4px 24px rgba(91,156,246,.3); }
.start-btn:hover { background:var(--accent2); transform:translateY(-2px); box-shadow:0 8px 32px rgba(91,156,246,.4); }
.start-btn:disabled { background:var(--s3); color:var(--text-muted); cursor:not-allowed; transform:none; box-shadow:none; }

.qhist { margin-top:30px; text-align:left; }
.qh-lbl { font-size:11px; text-transform:uppercase; letter-spacing:1px; color:var(--text-muted); font-weight:600; margin-bottom:11px; }
.qh-rows { display:flex; flex-direction:column; gap:7px; }
.qh-row { background:var(--s1); border:1px solid var(--border); border-radius:8px;
  padding:10px 14px; display:flex; align-items:center; justify-content:space-between; font-size:13px; }
.qh-score { font-weight:600; color:var(--accent); }
.qh-meta { color:var(--text-muted); font-style:italic; }

/* ─ QUIZ PLAYING ─ */
.qplay { animation:fadeUp .3s ease; }
.qp-hdr { display:flex; align-items:center; gap:14px; margin-bottom:24px; }
.qp-bar-wrap { flex:1; height:4px; background:var(--s3); border-radius:2px; overflow:hidden; }
.qp-bar { height:4px; background:linear-gradient(90deg,var(--accent),var(--accent2)); border-radius:2px; transition:width .4s cubic-bezier(.22,1,.36,1); }
.qp-lbl { font-size:12.5px; color:var(--text-muted); white-space:nowrap; }
.qp-score { font-size:12.5px; color:var(--accent); font-weight:600; white-space:nowrap; }

.qp-card { background:var(--s1); border:1px solid var(--border); border-radius:14px; padding:28px; margin-bottom:14px; position:relative; overflow:hidden; }
.qp-card::before { content:''; position:absolute; top:0;left:0;right:0;height:1px;
  background:linear-gradient(90deg,transparent,var(--accent-glow),transparent); }
.qp-type { font-size:11px; text-transform:uppercase; letter-spacing:1.3px; color:var(--text-muted);
  font-weight:600; margin-bottom:14px; display:flex; align-items:center; gap:8px; }
.qp-dot { width:7px; height:7px; border-radius:50%; background:var(--accent); opacity:.7; }
.qp-q { font-family:'Fraunces',serif; font-size:28px; font-weight:300; color:var(--text);
  line-height:1.3; margin-bottom:26px; letter-spacing:-.5px; }
.qp-q.ital { font-family:'Outfit',sans-serif; font-size:17px; font-style:italic; color:#bcc8dc; font-weight:300; }
.qp-opts { display:grid; grid-template-columns:1fr 1fr; gap:10px; }
@media(max-width:480px){.qp-opts{grid-template-columns:1fr}}
.qp-opt { background:var(--s2); border:1px solid var(--border); border-radius:9px;
  padding:14px 16px; font-family:'Outfit',sans-serif; font-size:14px; color:#aab8cc;
  text-align:left; cursor:pointer; transition:all .15s; line-height:1.5; }
.qp-opt:hover:not(:disabled) { border-color:var(--border-hi); background:var(--accent-dim); color:var(--text); transform:translateY(-1px); }
.qp-opt.right { background:rgba(78,203,122,.1); border-color:rgba(78,203,122,.35); color:#4ecb7a; }
.qp-opt.wrong { background:rgba(224,108,117,.08); border-color:rgba(224,108,117,.3); color:#e06c75; }
.qp-opt:disabled { cursor:default; transform:none; }
.qp-explain { margin-top:14px; background:var(--s2); border-left:3px solid var(--accent);
  border-radius:0 8px 8px 0; padding:12px 16px; font-size:13px; color:var(--text-dim);
  font-style:italic; animation:fadeUp .2s ease; }
.qp-next { margin-top:16px; background:var(--accent-dim); border:1px solid var(--border-hi);
  color:var(--accent); border-radius:8px; padding:10px 26px; font-family:'Outfit',sans-serif;
  font-size:14px; font-weight:600; cursor:pointer; transition:background .2s; }
.qp-next:hover { background:rgba(91,156,246,.22); }

/* ─ QUIZ DONE ─ */
.qdone { text-align:center; padding:28px 12px; animation:fadeUp .4s ease; }
.qd-pct { font-family:'Fraunces',serif; font-size:90px; font-weight:300; line-height:1;
  background:linear-gradient(135deg, var(--accent), var(--accent2));
  -webkit-background-clip:text; -webkit-text-fill-color:transparent; background-clip:text; }
.qd-frac { font-size:15px; color:var(--text-muted); margin-bottom:8px; }
.qd-grade { font-family:'Fraunces',serif; font-size:26px; font-weight:300; color:var(--text); margin-bottom:30px; }
.qd-btns { display:flex; gap:12px; justify-content:center; flex-wrap:wrap; }
.qd-p { background:var(--accent); color:#06090f; border:none; border-radius:9px; padding:12px 32px;
  font-family:'Outfit',sans-serif; font-size:15px; font-weight:600; cursor:pointer; transition:all .2s; }
.qd-p:hover { background:var(--accent2); }
.qd-s { background:none; border:1px solid var(--border-hi); color:var(--accent); border-radius:9px;
  padding:12px 24px; font-family:'Outfit',sans-serif; font-size:15px; cursor:pointer; transition:all .2s; }
.qd-s:hover { background:var(--accent-dim); }
`;

// ─── WORD CARD ──────────────────────────────────────────────────────
function WordCard({ data, phonetics, isSaved, onSave, onWord }) {
  const [ct, setCt] = useState("defs");
  const dc = {easy:"d-easy",medium:"d-medium",hard:"d-hard",advanced:"d-advanced"}[data.difficultyLevel]||"d-medium";
  const ipa = phonetics?.text || data.ipaPhonetic || "";
  const audio = phonetics?.audio || "";
  const play = () => { if(audio) new Audio(audio).play(); };

  return (
    <div className="wcard">
      <div className="wcard-hero">
        <div className="wcard-top">
          <div className="w-name"><AnimatedWord word={data.word} /></div>
          <div className="w-right">
            <span className={`diff-badge ${dc}`}>{data.difficultyLevel}</span>
            <button className={`save-btn${isSaved?" saved":""}`} onClick={onSave}>
              {isSaved ? "✓ Saved" : "+ Save"}
            </button>
          </div>
        </div>
        <div className="w-meta">
          {ipa && <span className="w-ipa">{ipa}</span>}
          {data.partOfSpeech && <span className="pos-tag">{data.partOfSpeech}</span>}
          {audio && <button className="play-btn" onClick={play}><span>▶</span> Pronounce</button>}
        </div>
        {data.wordFamily?.length > 0 && (
          <div className="w-family">
            <span className="wf-lbl">Related:</span>
            {data.wordFamily.map(w=><button key={w} className="wf-chip" onClick={()=>onWord(w)}>{w}</button>)}
          </div>
        )}
      </div>

      <div className="inner-tabs">
        {[["defs","📖 Definitions"],["ins","✨ Insights"]].map(([k,l])=>(
          <button key={k} className={`inner-tab${ct===k?" on":""}`} onClick={()=>setCt(k)}>{l}</button>
        ))}
      </div>

      <div className="card-body">
        {ct==="defs" && (data.meanings||[]).map((m,i)=>(
          <div key={i} className="mb">
            <div className="pos-head">{m.partOfSpeech}</div>
            <div className="def-list">
              {(m.definitions||[]).map((d,j)=>(
                <div key={j} className="def-row">
                  <span className="def-num">{j+1}.</span>
                  <div>
                    <div className="def-txt">{d.definition}</div>
                    {d.example && <div className="def-ex">{d.example}</div>}
                  </div>
                </div>
              ))}
            </div>
            {(m.synonyms?.length>0 || m.antonyms?.length>0) && (
              <div className="sa-row">
                {m.synonyms?.length>0 && <div className="sa-grp"><span className="sa-lbl">Synonyms:</span>{m.synonyms.slice(0,5).map(s=><button key={s} className="syn-chip" onClick={()=>onWord(s)}>{s}</button>)}</div>}
                {m.antonyms?.length>0 && <div className="sa-grp"><span className="sa-lbl">Antonyms:</span>{m.antonyms.slice(0,3).map(a=><button key={a} className="ant-chip" onClick={()=>onWord(a)}>{a}</button>)}</div>}
              </div>
            )}
          </div>
        ))}

        {ct==="ins" && (
          <div className="ins-grid">
            <div className="ins-card span2">
              <div className="ins-ico">🧠</div>
              <div className="ins-lbl">Memory Trick</div>
              <div className="ins-val">{data.mnemonic||"—"}</div>
            </div>
            <div className="ins-card">
              <div className="ins-ico">📜</div>
              <div className="ins-lbl">Etymology</div>
              <div className="ins-val">{data.etymology||"—"}</div>
            </div>
            <div className="ins-card">
              <div className="ins-ico">💡</div>
              <div className="ins-lbl">Usage Tip</div>
              <div className="ins-val">{data.usageTip||"—"}</div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// ─── SKELETON ───────────────────────────────────────────────────────
function Skeleton({ word }) {
  return (
    <div className="skel-card">
      <div className="skel-row">
        <div className="skel skel-line" style={{width:220,height:44}} />
        <div className="skel skel-line" style={{width:70,height:22}} />
      </div>
      <div className="skel skel-line" style={{width:140,height:16,marginBottom:20}} />
      {[90,75,95,60].map((w,i)=>(
        <div key={i} className="skel skel-line" style={{width:`${w}%`,marginBottom:10,height:13}} />
      ))}
      <div style={{marginTop:18,display:"flex",gap:8}}>
        {[60,80,50].map((w,i)=><div key={i} className="skel skel-line" style={{width:w,height:24,borderRadius:20}} />)}
      </div>
    </div>
  );
}

// ─── QUIZ ────────────────────────────────────────────────────────────
function Quiz({ words, history, onDone }) {
  const [phase, setPhase] = useState("land");
  const [count, setCount] = useState(10);
  const [qs, setQs] = useState([]);
  const [cur, setCur] = useState(0);
  const [sel, setSel] = useState(null);
  const [score, setScore] = useState(0);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const max = Math.min(words.length * 2, 20);

  const start = async () => {
    setBusy(true); setErr("");
    try {
      const n = Math.min(count, max);
      const questions = await buildQuiz(words, n);
      setQs(questions); setCur(0); setSel(null); setScore(0);
      setPhase("play");
    } catch (error) { setErr(humanizeError(error, "Couldn't generate quiz — please try again.")); }
    finally { setBusy(false); }
  };

  const pick = opt => {
    if(sel!==null) return;
    setSel(opt);
    if(opt===qs[cur].answer) setScore(s=>s+1);
  };

  const next = () => {
    if(cur+1>=qs.length) {
      onDone({score, total:qs.length, pct:Math.round(score/qs.length*100), date:new Date().toISOString()});
      setPhase("done");
    } else { setCur(c=>c+1); setSel(null); }
  };

  if(words.length<4) return <div className="empty"><div className="empty-ico">📚</div><div className="empty-msg">Save at least 4 words<br/>to unlock the quiz.</div></div>;

  if(phase==="done") {
    const pct=Math.round(score/qs.length*100);
    const grade=pct>=90?"Masterful! 🏆":pct>=75?"Excellent! 🌟":pct>=55?"Good effort! 📖":"Keep going! 💪";
    return <div className="qdone">
      <div className="qd-pct">{pct}%</div>
      <div className="qd-frac">{score} of {qs.length} correct</div>
      <div className="qd-grade">{grade}</div>
      <div className="qd-btns">
        <button className="qd-p" onClick={start}>Retry</button>
        <button className="qd-s" onClick={()=>setPhase("land")}>New Quiz</button>
      </div>
    </div>;
  }

  if(phase==="play") {
    const q=qs[cur];
    const ital=q.type==="def-to-word"||q.type==="fill-blank";
    const tl={"word-to-def":"Choose the definition","def-to-word":"Name the word","fill-blank":"Fill in the blank","synonym":"Find the synonym"}[q.type]||q.type;
    return <div className="qplay">
      <div className="qp-hdr">
        <span className="qp-lbl">Q {cur+1} / {qs.length}</span>
        <div className="qp-bar-wrap"><div className="qp-bar" style={{width:`${(cur/qs.length)*100}%`}} /></div>
        <span className="qp-score">✦ {score}</span>
      </div>
      <div className="qp-card">
        <div className="qp-type"><div className="qp-dot"/>{tl}</div>
        <div className={`qp-q${ital?" ital":""}`}>{q.prompt}</div>
        <div className="qp-opts">
          {(q.options||[]).map(o=>{
            let cl="qp-opt";
            if(sel!==null){ if(o===q.answer) cl+=" right"; else if(o===sel) cl+=" wrong"; }
            return <button key={o} className={cl} onClick={()=>pick(o)} disabled={sel!==null}>{o}</button>;
          })}
        </div>
        {sel!==null && q.explanation && <div className="qp-explain">💡 {q.explanation}</div>}
      </div>
      {sel!==null && <button className="qp-next" onClick={next}>{cur+1>=qs.length?"See Results →":"Next →"}</button>}
    </div>;
  }

  return <div className="quiz-land">
    <div className="quiz-hero">Vocabulary Quiz</div>
    <div className="quiz-sub">Questions generated from your saved words</div>
    {err && <div className="err" style={{marginBottom:18}}>⚠ {err}</div>}
    <div className="quiz-setup">
      <div className="qs-lbl">Number of questions</div>
      <div className="q-pills">
        {[5,10,15,20].map(n=>{ const a=Math.min(n,max); return <button key={n} className={`q-pill${count===a?" on":""}`} onClick={()=>setCount(a)}>{a}</button>; })}
      </div>
    </div>
    <button className="start-btn" onClick={start} disabled={busy}>{busy?"Generating…":"Begin Quiz"}</button>
    {history.length>0 && <div className="qhist">
      <div className="qh-lbl">Recent Scores</div>
      <div className="qh-rows">{[...history].reverse().slice(0,5).map((h,i)=>(
        <div key={i} className="qh-row">
          <span className="qh-score">{h.pct}%</span>
          <span className="qh-meta">{h.score}/{h.total} · {new Date(h.date).toLocaleDateString("en-IN",{day:"numeric",month:"short",year:"numeric"})}</span>
        </div>
      ))}</div>
    </div>}
  </div>;
}

// ─── APP ─────────────────────────────────────────────────────────────
function App() {
  const [tab, setTab] = useState("search");
  const [q, setQ] = useState("");
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");
  const [result, setResult] = useState(null);
  const [phon, setPhon] = useState(null);
  const [words, setWords] = useState([]);
  const [ready, setReady] = useState(false);
  const [filter, setFilter] = useState("");
  const [sort, setSort] = useState("newest");
  const [modal, setModal] = useState(null);
  const [history, setHistory] = useState([]);
  const ref = useRef(null);

  useEffect(()=>{
    load(WORDS_KEY).then(w=>{setWords(w);setReady(true);});
    load(QUIZ_KEY).then(setHistory);
  },[]);

  const isSaved = result ? words.some(w=>w.word===result.word) : false;

  const search = useCallback(async (word) => {
    const w = (word||q).trim();
    if(!w) return;
    setLoading(true); setErr(""); setResult(null); setPhon(null);
    try {
      // Run both in parallel; phonetics failure is non-fatal
      const [ai, ph] = await Promise.allSettled([lookupWord(w), getPhonetics(w)]);
      if(ai.status==="rejected") throw new Error("not_found");
      setResult(ai.value);
      setPhon(ph.status==="fulfilled" ? ph.value : null);
    } catch (error) {
      setErr(humanizeError(error, `Could not find "${w}". Please check the spelling and try again.`));
    } finally { setLoading(false); }
  }, [q]);

  const doSave = async () => {
    if(!result) return;
    const fd = result.meanings?.[0]?.definitions?.[0]?.definition || "";
    const entry = {
      word: result.word,
      shortDef: fd.length>92 ? fd.slice(0,92)+"…" : fd,
      partOfSpeech: result.partOfSpeech || result.meanings?.[0]?.partOfSpeech || "",
      difficultyLevel: result.difficultyLevel || "medium",
      savedAt: new Date().toISOString(),
      data: result, phonetics: phon,
    };
    const up = [entry, ...words.filter(w=>w.word!==result.word)];
    setWords(up); await save(WORDS_KEY, up);
  };

  const doDelete = async word => {
    const up = words.filter(w=>w.word!==word);
    setWords(up); await save(WORDS_KEY, up);
  };

  const onQuizDone = async rec => {
    const up = [...history, rec];
    setHistory(up); await save(QUIZ_KEY, up);
  };

  const goWord = w => {
    setQ(w); setTab("search"); setModal(null);
    setTimeout(()=>{ search(w); ref.current?.focus(); }, 10);
  };

  const dc = d => ({easy:"d-easy",medium:"d-medium",hard:"d-hard",advanced:"d-advanced"}[d]||"d-medium");

  const shown = [...words]
    .sort((a,b)=>{
      if(sort==="newest") return new Date(b.savedAt)-new Date(a.savedAt);
      if(sort==="oldest") return new Date(a.savedAt)-new Date(b.savedAt);
      if(sort==="alpha") return a.word.localeCompare(b.word);
      if(sort==="difficulty"){ const o={easy:0,medium:1,hard:2,advanced:3}; return (o[b.difficultyLevel]||1)-(o[a.difficultyLevel]||1); }
      return 0;
    })
    .filter(w=>w.word.toLowerCase().includes(filter.toLowerCase())||(w.shortDef||"").toLowerCase().includes(filter.toLowerCase()));

  return (
    <>
      <style>{CSS}</style>
      <div className="app">
        <AuroraCanvas />
        <div className="wrap">

          {/* Header */}
          <div className="hdr">
            <div className="hdr-row">
              <div className="logo">
                <div className="logo-name">VocabVault</div>
              </div>
              {ready && <div className="stat-chips">
                <div className="stat-chip"><strong>{words.length}</strong> words</div>
                <div className="stat-chip"><strong>{history.length}</strong> quizzes</div>
              </div>}
            </div>
          </div>

          {/* Tabs */}
          <div className="tabs">
            <button className={`tab${tab==="search"?" on":""}`} onClick={()=>setTab("search")}>🔍 Search</button>
            <button className={`tab${tab==="words"?" on":""}`} onClick={()=>setTab("words")}>
              📚 My Words {words.length>0&&<span className="tab-n">{words.length}</span>}
            </button>
            <button className={`tab${tab==="quiz"?" on":""}`} onClick={()=>setTab("quiz")}>🧪 Quiz</button>
          </div>

          {/* SEARCH */}
          {tab==="search" && <>
            <div className="search-wrap">
              <div className="search-field">
                <span className="search-ico">⌕</span>
                <input ref={ref} className="search-in" placeholder="Look up any word…" value={q}
                  onChange={e=>setQ(e.target.value)} onKeyDown={e=>e.key==="Enter"&&search()}
                  autoFocus />
                {q && <button className="clr" onClick={()=>{setQ("");setResult(null);setErr("");}}>×</button>}
              </div>
              <button className="go-btn" onClick={()=>search()} disabled={loading||!q.trim()}>
                {loading?"…":"Look up"}
              </button>
            </div>

            {loading && <Skeleton word={q} />}
            {err && !loading && <div className="err">🔎 {err}</div>}
            {result && !loading && <WordCard data={result} phonetics={phon} isSaved={isSaved} onSave={doSave} onWord={goWord} />}
            {!result && !loading && !err && (
              <div className="empty" style={{paddingTop:52}}>
                <div className="empty-ico">✦</div>
                <div className="empty-msg">Search any English word for definitions,<br/>etymology, pronunciation & memory tricks.</div>
              </div>
            )}
          </>}

          {/* MY WORDS */}
          {tab==="words" && <>
            {words.length>0 && <div className="toolbar">
              <input className="filter-in" placeholder="Filter words…" value={filter} onChange={e=>setFilter(e.target.value)} />
              <select className="sort-sel" value={sort} onChange={e=>setSort(e.target.value)}>
                <option value="newest">Newest first</option>
                <option value="oldest">Oldest first</option>
                <option value="alpha">A → Z</option>
                <option value="difficulty">Hardest first</option>
              </select>
            </div>}
            {shown.length===0 && words.length===0 && <div className="empty"><div className="empty-ico">📖</div><div className="empty-msg">No words saved yet.<br/>Search a word and tap "+ Save".</div></div>}
            {shown.length===0 && words.length>0 && <div className="empty"><div className="empty-msg">No words match.</div></div>}
            <div className="words-list">
              {shown.map(w=>(
                <div key={w.word} className="w-item" onClick={()=>setModal(w)}>
                  <div className="wi-word">{w.word}</div>
                  <div className="wi-mid">
                    <div className="wi-def">{w.shortDef}</div>
                    <div className="wi-tags">
                      {w.partOfSpeech&&<span className="wi-tag t-pos">{w.partOfSpeech}</span>}
                      {w.difficultyLevel&&<span className={`wi-tag diff-badge ${dc(w.difficultyLevel)}`}>{w.difficultyLevel}</span>}
                    </div>
                  </div>
                  <div className="wi-date">{new Date(w.savedAt).toLocaleDateString("en-IN",{day:"numeric",month:"short"})}</div>
                  <button className="del-btn" onClick={e=>{e.stopPropagation();doDelete(w.word);}}>×</button>
                </div>
              ))}
            </div>
          </>}

          {/* QUIZ */}
          {tab==="quiz" && <Quiz words={words} history={history} onDone={onQuizDone} />}

        </div>

        {/* Modal */}
        {modal && <div className="overlay" onClick={()=>setModal(null)}>
          <div className="modal" onClick={e=>e.stopPropagation()}>
            <button className="modal-x" onClick={()=>setModal(null)}>✕ Close</button>
            <WordCard data={modal.data} phonetics={modal.phonetics} isSaved={true} onSave={()=>{}} onWord={goWord} />
          </div>
        </div>}
      </div>
    </>
  );
}

const root = ReactDOM.createRoot(document.getElementById("root"));
root.render(<App />);
