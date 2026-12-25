import fs from 'fs';

const {
  GEMINI_API_KEY,
  GARMIN_API_KEY
} = process.env;

const USER_GOAL = {
  currentFtp: 280,
  raceMonth: 7,
  raceDurationHours: 4.5,
  preferIndoorWeekdays: true
};

// 1. ZÍSKÁNÍ ACCESS TOKENU Z GARMIN PERSONAL API
async function getGarminToken() {
  if (!GARMIN_API_KEY) throw new Error("Chybí GARMIN_API_KEY v GitHub Secrets.");

  const host = ['personal', 'connectapi', 'garmin', 'com'].join('.');
  const url = `https://${host}/personalapitoken-service/personal-api/personal-api-key/token`;

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Authorization': `ApiKey ${GARMIN_API_KEY}` }
  });

  if (!res.ok) {
    throw new Error(`Chyba autentizace Garmin (${res.status}): ${await res.text()}`);
  }

  const text = await res.text();
  try {
    const parsed = JSON.parse(text);
    return parsed.access_token || text.trim();
  } catch {
    return text.trim();
  }
}

// Pomocná funkce pro volání oficiálních Garmin Personal API endpointů
async function fetchGarminGet(path, token) {
  const host = ['personal', 'connectapi', 'garmin', 'com'].join('.');
  const url = `https://${host}${path}`;

  const res = await fetch(url, {
    headers: { 'Authorization': `Bearer ${token}` }
  });

  if (!res.ok) {
    console.log(`Info: Endpoint ${path} vrátil stav ${res.status}`);
    return null;
  }
  return await res.json();
}

// 2. STAŽENÍ REÁLNÝCH DAT Z GARMINU (Dnes i včera pro jistotu ranní synchronizace)
async function fetchGarminData() {
  const token = await getGarminToken();
  const today = new Date().toISOString().split('T')[0];
  const yesterday = new Date(Date.now() - 86400000).toISOString().split('T')[0];
  const weekAgo = new Date(Date.now() - 7 * 86400000).toISOString().split('T')[0];

  const [summaryToday, summaryYesterday, sleepToday, sleepYesterday, hrv, activities] = await Promise.all([
    fetchGarminGet(`/usersummary-service/v2/dailysummaries?calendarDate=${today}`, token),
    fetchGarminGet(`/usersummary-service/v2/dailysummaries?calendarDate=${yesterday}`, token),
    fetchGarminGet(`/sleep-service/sleep/dailySleepSummariesByDate?date=${today}`, token),
    fetchGarminGet(`/sleep-service/sleep/dailySleepSummariesByDate?date=${yesterday}`, token),
    fetchGarminGet(`/hrv-service/hrv/daily/${weekAgo}/${today}`, token),
    fetchGarminGet(`/activitylist-service/activities/search/activities?start=0&limit=10`, token)
  ]);

  const rawData = {
    fetchedAt: new Date().toISOString(),
    dailySummary: summaryToday || summaryYesterday,
    sleep: sleepToday || sleepYesterday,
    hrv: hrv,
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

  console.log("Stažená reálná data z Garminu:", JSON.stringify(rawData, null, 2));
  return rawData;
}

// 3. GENEROVÁNÍ PLÁNU POMOCÍ GEMINI 3.5 FLASH-LITE
async function generatePlanWithGemini(garminData) {
  if (!GEMINI_API_KEY) throw new Error("Chybí GEMINI_API_KEY v GitHub Secrets.");

  const systemPrompt = `
Jsi elitní cyklistický a kondiční trenér. Na základě reálných dat z Garmin Connect Personal API vyhodnoť stav sportovce (skóre připravenosti 0-100) a vytvoř strukturovaný tréninkový plán na 7 dní dopředu (začínající dnešním dnem ${new Date().toISOString().split('T')[0]}) striktně ve formátu JSON.

DŮLEŽITÉ: V poli "coachNote" konkrétně cituj reálná čísla z přiložených Garmin dat (např. skóre spánku, HRV, klidový tep, Body Battery nebo poslední aktivitu), aby uživatel viděl přímou vazbu na svá data.

ZNALOSTNÍ DATABÁZE A KAUZALITA METRIK:
1. VYHODNOCENÍ PŘIPRAVENOSTI:
   - Pokud je HRV status UNBALANCED/LOW, klidový tep zvýšený o +5 nad normál nebo spánek narušený -> dnešní trénink nastav na STOP (volno) nebo RECOVERY (lehké vytočení Z1, max 45 min).
   - Mírná únava -> sniž cílové watty o 7 % (ADJUST).
   - Metriky v normě -> OPTIMAL (100 % plánu).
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
  "readiness": { "score": číslo_0_az_100, "status": "OPTIMAL|ADJUST|RECOVERY|STOP", "coachNote": "Konkrétní zdůvodnění s citací reálných čísel z Garminu" },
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

  const userDataPrompt = `Reálná data sportovce stažená z Garmin Connect:\n${JSON.stringify(garminData, null, 2)}`;

  const aiHost = ['generativelanguage', 'googleapis', 'com'].join('.');
  const geminiUrl = `https://${aiHost}/v1beta/models/gemini-3.5-flash-lite:generateContent`;

  const response = await fetch(geminiUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': GEMINI_API_KEY
    },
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

async function main() {
  console.log("Stahuji reálná data z Garmin Connect Personal API...");
  const garminData = await fetchGarminData();

  console.log("Generuji tréninkový plán pomocí Gemini 3.5 Flash-Lite...");
  const newPlan = await generatePlanWithGemini(garminData);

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
  console.log("Hotovo! Soubor plan.json byl aktualizován na základě reálných dat.");
}

main().catch(err => {
  console.error("Chyba při běhu agenta:", err);
  process.exit(1);
});
