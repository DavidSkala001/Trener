import fs from 'fs';

// Načtení klíčů z GitHub Secrets (Intervals už není potřeba)
const {
  GEMINI_API_KEY,
  GARMIN_API_KEY
} = process.env;

// Vaše základní nastavení cíle a aktuálního FTP
const USER_GOAL = {
  currentFtp: 280,          // Vaše aktuální FTP ve wattech
  raceMonth: 7,             // Měsíc cílového závodu (1-12)
  raceDurationHours: 4.5,   // Délka závodu v hodinách
  preferIndoorWeekdays: true // V týdnu trenažér (Rouvy), o víkendu venku
};

const GARMIN_BASE = 'https://personal.connectapi.garmin.com';

// 1. ZÍSKÁNÍ DOČASNÉHO ACCESS TOKENU Z GARMIN PERSONAL API
async function getGarminToken() {
  if (!GARMIN_API_KEY) throw new Error("Chybí GARMIN_API_KEY v GitHub Secrets.");

  const res = await fetch(`${GARMIN_BASE}/personalapitoken-service/personal-api/personal-api-key/token`, {
    method: 'POST',
    headers: { 'Authorization': `ApiKey ${GARMIN_API_KEY}` }
  });

  if (!res.ok) {
    throw new Error(`Chyba autentizace Garmin (${res.status}): ${await res.text()}`);
  }

  // Garmin vrací JWT token jako prostý text (nebo JSON)
  const text = await res.text();
  try {
    const parsed = JSON.parse(text);
    return parsed.access_token || text.trim();
  } catch {
    return text.trim();
  }
}

// Pomocná funkce pro volání Garmin endpointů
async function fetchGarminEndpoint(path, token) {
  const res = await fetch(`${GARMIN_BASE}${path}`, {
    headers: { 'Authorization': `Bearer ${token}` }
  });
  return res.ok ? await res.json() : null;
}

// 2. STAŽENÍ VŠECH POTŘEBNÝCH DAT Z GARMINU (HRV, Spánek, Tep, Aktivity)
async function fetchGarminData() {
  const token = await getGarminToken();
  const today = new Date().toISOString().split('T')[0];
  const weekAgo = new Date(Date.now() - 7 * 86400000).toISOString().split('T')[0];

  const [dailySummary, sleep, hrv, activities] = await Promise.all([
    fetchGarminEndpoint(`/usersummary-service/v2/dailysummaries?calendarDate=${today}`, token),
    fetchGarminEndpoint(`/sleep-service/sleep/dailySleepSummariesByDate?date=${today}`, token),
    fetchGarminEndpoint(`/hrv-service/hrv/daily/${weekAgo}/${today}`, token),
    fetchGarminEndpoint(`/activitylist-service/activities/search/activities?start=0&limit=10`, token)
  ]);

  return {
    date: today,
    dailySummary,
    sleep,
    hrv,
    recentActivities: Array.isArray(activities) ? activities.map(a => ({
      name: a.activityName,
      type: a.activityType?.typeKey,
      date: a.startTimeLocal,
      durationMin: Math.round((a.duration || 0) / 60),
      avgPower: a.avgPower || null,
      normPower: a.normPower || null,
      avgHR: a.averageHR || null,
      trainingLoad: a.activityTrainingLoad || null
    })) : []
  };
}

// 3. VOLÁNÍ GOOGLE GEMINI S NAŠÍ ZNALOSTNÍ DATABÁZÍ
async function generatePlanWithGemini(garminData) {
  const systemPrompt = `
Jsi elitní cyklistický a kondiční trenér. Na základě surových dat z Garmin Connect Personal API vyhodnoť stav sportovce (vlastní skóre připravenosti 0-100) a vytvoř strukturovaný tréninkový plán na 7 dní dopředu striktně ve formátu JSON.

ZNALOSTNÍ DATABÁZE A KAUZALITA METRIK:
1. VYHODNOCENÍ PŘIPRAVENOSTI (z Garmin HRV, spánku, klidového tepu a Body Battery):
   - Pokud je HRV status UNBALANCED/LOW, klidový tep zvýšený o +5 nad normál nebo spánek výrazně narušený -> dnešní trénink nastav na STOP (volno) nebo RECOVERY (lehké vytočení Z1, max 45 min).
   - Pokud je mírná únava (horší spánek nebo vyšší zátěž z posledních 2 dnů) -> sniž cílové watty o 7 % (ADJUST).
   - Pokud jsou metriky v normě -> OPTIMAL (100 % plánu).
2. PERIODIZACE PODLE CÍLE:
   - Měsíc závodu: ${USER_GOAL.raceMonth}, délka závodu: ${USER_GOAL.raceDurationHours} hod.
   - > 12 týdnů: Báze (Z2 + maximální síla 4-6 opakování).
   - 6-12 týdnů: Rozvoj (Sweet Spot / Práh + udržovací dynamická síla).
   - 2-6 týdnů: Specifická příprava (Durability - intervaly až po spálení ~1500 kJ, bez těžké síly nohou).
   - <= 2 týdny: Taper (snížení objemu o 40 %, zachování krátkých VO2max stimulů).
3. PRAVIDLO INTERFERENCE (Kolo + Běh + Síla):
   - Nikdy nedávej těžkou sílu nohou den před klíčovými intervaly.
   - V pracovní dny preferuj strukturovaný trenažér (Rouvy), o víkendu delší venkovní jízdu.
   - U cyklistiky uveď přesné minuty a watty (vypočtené z FTP: ${USER_GOAL.currentFtp} W).
   - U síly uveď partie, konkrétní cviky, počet sérií a opakování.
   - U běhu uveď délku a zónu tepové frekvence (TF).

POŽADOVANÝ VÝSTUPNÍ FORMÁT (vrať POUZE čistý validní JSON bez markdown značek):
{
  "generatedAt": "ISO datum",
  "currentPhase": "Název fáze",
  "ftp": ${USER_GOAL.currentFtp},
  "readiness": { "score": číslo_0_az_100, "status": "OPTIMAL|ADJUST|RECOVERY|STOP", "coachNote": "Krátké zdůvodnění dnešní úpravy podle dat z Garminu v češtině" },
  "ftpHistory": [ { "date": "YYYY-MM-DD", "ftp": ${USER_GOAL.currentFtp} } ],
  "days": [
    {
      "date": "YYYY-MM-DD",
      "dayName": "Název dne",
      "sport": "Cycling|Running|Strength|Rest",
      "title": "Název tréninku",
      "totalMinutes": číslo,
      "environment": "Indoor (Rouvy)|Outdoor|Gym|None",
      "intervals": [
        { "name": "Název úseku", "durationMin": číslo, "watts": číslo_nebo_null, "targetHR": "text_nebo_null", "zone": "Z1-Z5" }
      ],
      "exercises": [
        { "bodyPart": "Partie", "exercise": "Název cviku", "sets": číslo, "reps": "počet" }
      ]
    }
  ]
}
`;

  const userDataPrompt = `
Aktuální data sportovce přímo z Garmin Connect:
${JSON.stringify(garminData, null, 2)}
`;

  const response = await fetch(`https://googleapis.com{GEMINI_API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: systemPrompt + "\n\n" + userDataPrompt }] }],
      generationConfig: { responseMimeType: "application/json" }
    })
  });

  if (!response.ok) {
    throw new Error(`Chyba Gemini API (${response.status}): ${await response.text()}`);
  }

  const result = await response.json();
  const jsonText = result.candidates[0].content.parts[0].text;
  return JSON.parse(jsonText);
}

// HLAVNÍ BĚH SKRIPTU
async function main() {
  console.log("Stahuji data z Garmin Connect Personal API...");
  const garminData = await fetchGarminData();

  console.log("Generuji tréninkový plán pomocí Gemini AI...");
  const newPlan = await generatePlanWithGemini(garminData);

  // Zachování historie FTP z předchozího plan.json, pokud existuje
  if (fs.existsSync('plan.json')) {
    try {
      const oldPlan = JSON.parse(fs.readFileSync('plan.json', 'utf8'));
      if (Array.isArray(oldPlan.ftpHistory)) {
        newPlan.ftpHistory = oldPlan.ftpHistory;
        const today = new Date().toISOString().split('T')[0];
        if (!newPlan.ftpHistory.some(item => item.date === today)) {
          newPlan.ftpHistory.push({ date: today, ftp: newPlan.ftp });
        }
      }
    } catch (e) {}
  }

  fs.writeFileSync('plan.json', JSON.stringify(newPlan, null, 2));
  console.log("Hotovo! Soubor plan.json byl úspěšně aktualizován z Garmin dat.");
}

main().catch(err => {
  console.error("Chyba při běhu agenta:", err);
  process.exit(1);
});
