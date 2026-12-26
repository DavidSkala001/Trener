import fs from 'fs';

const {
  GEMINI_API_KEY,
  GARMIN_API_KEY
} = process.env;

const USER_GOAL = {
  fallbackFtp: 280,         // Použije se jen pokud Garmin nemá žádné FTP ani watty v aktivitách
  raceMonth: 7,             // Měsíc cílového závodu (1-12)
  raceDurationHours: 4.5,   // Délka závodu v hodinách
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
    throw new Error(`Chybí nebo neplatný Garmin klíč (${res.status}): ${await res.text()}`);
  }

  const text = await res.text();
  try {
    const parsed = JSON.parse(text);
    return parsed.access_token || text.trim();
  } catch {
    return text.trim();
  }
}

async function fetchGarminGet(path, token) {
  const host = ['personal', 'connectapi', 'garmin', 'com'].join('.');
  const url = `https://${host}${path}`;

  const res = await fetch(url, {
    headers: { 'Authorization': `Bearer ${token}` }
  });

  if (!res.ok) return null;
  return await res.json();
}

// 2. STAŽENÍ KOMPLETNÍCH DAT VČETNĚ REÁLNÉHO FTP Z GARMINU
async function fetchGarminData() {
  const token = await getGarminToken();
  const today = new Date().toISOString().split('T')[0];
  const yesterday = new Date(Date.now() - 86400000).toISOString().split('T')[0];
  const twoWeeksAgo = new Date(Date.now() - 14 * 86400000).toISOString().split('T')[0];

  const [summaryToday, summaryYesterday, sleepToday, sleepYesterday, hrvHistory, activities, ftpData, userSettings] = await Promise.all([
    fetchGarminGet(`/usersummary-service/v2/dailysummaries?calendarDate=${today}`, token),
    fetchGarminGet(`/usersummary-service/v2/dailysummaries?calendarDate=${yesterday}`, token),
    fetchGarminGet(`/sleep-service/sleep/dailySleepSummariesByDate?date=${today}`, token),
    fetchGarminGet(`/sleep-service/sleep/dailySleepSummariesByDate?date=${yesterday}`, token),
    fetchGarminGet(`/hrv-service/hrv/daily/${twoWeeksAgo}/${today}`, token),
    fetchGarminGet(`/activitylist-service/activities/search/activities?start=0&limit=30`, token),
    fetchGarminGet(`/biometric-service/biometric/latestFunctionalThresholdPower/CYCLING`, token),
    fetchGarminGet(`/userprofile-service/userprofile/user-settings`, token)
  ]);

  const formattedActivities = Array.isArray(activities) ? activities.map(a => ({
    id: a.activityId,
    name: a.activityName,
    type: a.activityType?.typeKey || 'other',
    date: a.startTimeLocal ? a.startTimeLocal.split(' ')[0] : null,
    startTime: a.startTimeLocal,
    durationMin: Math.round((a.duration || 0) / 60),
    distanceKm: a.distance ? Math.round((a.distance / 1000) * 10) / 10 : 0,
    avgPower: a.avgPower || null,
    normPower: a.normPower || null,
    avgHR: a.averageHR || null,
    trainingLoad: a.activityTrainingLoad || null
  })) : [];

  // Zjištění skutečného FTP z Garmin profilu nebo odhad z nejsilnější jízdy
  let detectedFtp = ftpData?.functionalThresholdPower
    || userSettings?.userData?.functionalThresholdPower
    || null;

  if (!detectedFtp && formattedActivities.length > 0) {
    const ridesWithPower = formattedActivities.filter(a => (a.normPower || a.avgPower) && a.durationMin >= 20);
    if (ridesWithPower.length > 0) {
      const bestPower = Math.max(...ridesWithPower.map(a => a.normPower || a.avgPower));
      detectedFtp = Math.round(bestPower * 0.95);
    }
  }

  const finalFtp = detectedFtp ? Math.round(Number(detectedFtp)) : USER_GOAL.fallbackFtp;
  console.log(`Zjištěné FTP z Garminu: ${finalFtp} W (zdroj: ${detectedFtp ? 'Garmin profil/aktivity' : 'výchozí hodnota'})`);

  return {
    date: today,
    ftp: finalFtp,
    dailySummary: summaryToday || summaryYesterday,
    sleep: sleepToday || sleepYesterday,
    hrvHistory: hrvHistory,
    completedActivities: formattedActivities
  };
}

// 3. GENEROVÁNÍ PLÁNU POMOCÍ GEMINI 3.5 FLASH-LITE
async function generatePlanWithGemini(garminData) {
  if (!GEMINI_API_KEY) throw new Error("Chybí GEMINI_API_KEY v GitHub Secrets.");

  const currentFtp = garminData.ftp;
  const todayStr = new Date().toISOString().split('T')[0];

  const systemPrompt = `
Jsi elitní cyklistický a kondiční trenér (Athlete OS). Na základě reálných dat z Garmin Connect Personal API vyhodnoť stav sportovce (skóre připravenosti 0-100) a vytvoř strukturovaný tréninkový plán na 7 dní dopředu (začínající dnešním dnem ${todayStr}) striktně ve formátu JSON.

DŮLEŽITÉ: Veškeré watty v cyklistických trénincích MUSÍ být přesně vypočteny z reálného FTP sportovce: ${currentFtp} W.

ZNALOSTNÍ DATABÁZE A KAUZALITA METRIK:
1. VYHODNOCENÍ PŘIPRAVENOSTI:
   - Pokud je HRV status UNBALANCED/LOW, klidový tep zvýšený o +5 nad normál nebo spánek narušený -> dnešní trénink nastav na STOP (volno) nebo RECOVERY (lehké vytočení Z1, max 45 min, ~50% FTP).
   - Mírná únava -> sniž cílové watty o 7 % (ADJUST).
   - Metriky v normě -> OPTIMAL (100 % plánu).
2. ZÓNY VÝKONU Z FTP (${currentFtp} W):
   - Z1 Regenerace: < ${Math.round(currentFtp * 0.55)} W
   - Z2 Vytrvalost: ${Math.round(currentFtp * 0.56)}–${Math.round(currentFtp * 0.75)} W
   - Z3 Tempo / Sweet Spot: ${Math.round(currentFtp * 0.88)}–${Math.round(currentFtp * 0.94)} W
   - Z4 Práh (FTP): ${Math.round(currentFtp * 0.95)}–${Math.round(currentFtp * 1.05)} W
   - Z5 VO2max: ${Math.round(currentFtp * 1.06)}–${Math.round(currentFtp * 1.20)} W
3. PERIODIZACE PODLE CÍLE:
   - Měsíc závodu: ${USER_GOAL.raceMonth}, délka závodu: ${USER_GOAL.raceDurationHours} hod.
4. PRAVIDLO INTERFERENCE:
   - Nikdy nedávej těžkou sílu nohou den před klíčovými intervaly.
   - V pracovní dny preferuj trenažér (Indoor Rouvy), o víkendu delší venkovní jízdu (Outdoor).

POŽADOVANÝ VÝSTUPNÍ FORMÁT (vrať POUZE čistý validní JSON bez markdown značek):
{
  "generatedAt": "${new Date().toISOString()}",
  "currentPhase": "Název fáze",
  "ftp": ${currentFtp},
  "readiness": { "score": číslo_0_az_100, "status": "OPTIMAL|ADJUST|RECOVERY|STOP", "coachNote": "Konkrétní zdůvodnění s citací reálných čísel z Garminu" },
  "ftpHistory": [ { "date": "${todayStr}", "ftp": ${currentFtp} } ],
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

  const userDataPrompt = `Reálná data sportovce stažená z Garmin Connect:\n${JSON.stringify({
    ftp: currentFtp,
    dailySummary: garminData.dailySummary,
    sleep: garminData.sleep,
    hrvHistory: garminData.hrvHistory,
    recentActivities: garminData.completedActivities.slice(0, 10)
  }, null, 2)}`;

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
  const aiPlan = JSON.parse(jsonText);

  aiPlan.ftp = currentFtp;
  aiPlan.garminHistory = {
    activities: garminData.completedActivities,
    hrv: garminData.hrvHistory,
    latestSleep: garminData.sleep,
    latestDaily: garminData.dailySummary
  };

  return aiPlan;
}

async function main() {
  console.log("Stahuji reálná data a FTP z Garmin Connect...");
  const garminData = await fetchGarminData();

  console.log("Generuji tréninkový plán pomocí Gemini...");
  const newPlan = await generatePlanWithGemini(garminData);

  if (fs.existsSync('plan.json')) {
    try {
      const oldPlan = JSON.parse(fs.readFileSync('plan.json', 'utf8'));
      if (Array.isArray(oldPlan.ftpHistory)) {
        newPlan.ftpHistory = oldPlan.ftpHistory;
        const today = new Date().toISOString().split('T')[0];
        if (!newPlan.ftpHistory.some(item => item.date === today)) {
          newPlan.ftpHistory.push({ date: today, ftp: newPlan.ftp });
        } else {
          newPlan.ftpHistory[newPlan.ftpHistory.length - 1].ftp = newPlan.ftp;
        }
      }
    } catch (e) {}
  }

  fs.writeFileSync('plan.json', JSON.stringify(newPlan, null, 2));
  console.log(`Hotovo! Soubor plan.json byl aktualizován s FTP ${newPlan.ftp} W.`);
}

main().catch(err => {
  console.error("Chyba při běhu agenta:", err);
  process.exit(1);
});
