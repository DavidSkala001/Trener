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

// 1. VÝMĚNA PERSONAL API KLÍČE ZA ACCESS TOKEN
async function getGarminToken() {
  if (!GARMIN_API_KEY) throw new Error("Chybí GARMIN_API_KEY v GitHub Secrets.");

  const tokenEndpoint = 'https://personal.connectapi.garmin.com/personalapitoken-service/personal-api/personal-api-key/token';
  const res = await fetch(tokenEndpoint, {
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

// Pomocná funkce pro čtení z oficiálního Garmin Personal API (bere posledních N dní)
async function fetchGarminWellness(endpointPath, token, daysBack = 7) {
  const endSec = Math.floor(Date.now() / 1000);
  const startSec = endSec - (daysBack * 86400);
  const fullUrl = `https://garmin.com{endpointPath}?uploadStartTimeInSeconds=${startSec}&uploadEndTimeInSeconds=${endSec}`;

  const res = await fetch(fullUrl, {
    headers: { 'Authorization': `Bearer ${token}` }
  });

  if (!res.ok) {
    console.log(`Info: Endpoint ${endpointPath} vrátil stav ${res.status}`);
    return null;
  }
  return await res.json();
}

// 2. STAŽENÍ REÁLNÝCH DAT Z GARMINU (Spánek, HRV, Denní souhrn, Aktivity)
async function fetchGarminData() {
  const token = await getGarminToken();

  const [dailies, sleeps, hrvData, activities] = await Promise.all([
    fetchGarminWellness('wellness-api/rest/dailies', token, 3),
    fetchGarminWellness('wellness-api/rest/sleeps', token, 3),
    fetchGarminWellness('wellness-api/rest/hrv', token, 7),
    fetchGarminWellness('wellness-api/rest/activities', token, 7)
  ]);

  const rawData = {
    fetchedAt: new Date().toISOString(),
    dailies: Array.isArray(dailies) ? dailies.slice(-2) : dailies,
    sleeps: Array.isArray(sleeps) ? sleeps.slice(-2) : sleeps,
    hrv: Array.isArray(hrvData) ? hrvData.slice(-5) : hrvData,
    activities: Array.isArray(activities) ? activities.map(a => ({
      name: a.activityName,
      type: a.activityType,
      startTime: a.startTimeInSeconds ? new Date(a.startTimeInSeconds * 1000).toISOString() : null,
      durationMin: Math.round((a.durationInSeconds || 0) / 60),
      avgHR: a.averageHeartRateInBeatsPerMinute || null,
      avgPower: a.averagePowerInWatts || null,
      normPower: a.normalizedPowerInWatts || null
    })) : []
  };

  console.log("Stažená reálná data z Garminu:", JSON.stringify(rawData, null, 2));
  return rawData;
}

// 3. GENEROVÁNÍ PLÁNU POMOCÍ GEMINI 3.5 FLASH
async function generatePlanWithGemini(garminData) {
  if (!GEMINI_API_KEY) throw new Error("Chybí GEMINI_API_KEY v GitHub Secrets.");

  const systemPrompt = `
Jsi elitní cyklistický a kondiční trenér. Na základě reálných dat z Garmin Connect Personal API vyhodnoť stav sportovce (skóre připravenosti 0-100) a vytvoř strukturovaný tréninkový plán na 7 dní dopředu (začínající dnešním dnem ${new Date().toISOString().split('T')[0]}) striktně ve formátu JSON.

DŮLEŽITÉ: V poli "coachNote" konkrétně cituj reálná čísla z přiložených Garmin dat (např. délku spánku, HRV, klidový tep nebo poslední aktivitu), aby uživatel viděl přímou vazbu na svá data. Pokud jsou některá denní data prázdná (např. hodinky se dnes ještě nesynchronizovaly), vycházej z nejnovějšího dostupného dne v datech a zmiň to.

ZNALOSTNÍ DATABÁZE A KAUZALITA METRIK:
1. VYHODNOCENÍ PŘIPRAVENOSTI:
   - Pokud je HRV nízké/nevyvážené, klidový tep zvýšený o +5 nad normál nebo spánek narušený -> dnešní trénink nastav na STOP (volno) nebo RECOVERY (lehké vytočení Z1, max 45 min).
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
   - U běhu uveď délku a zónu tepové frefrekvence (TF).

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

  const geminiEndpoint = 'https://googleapis.com';
  const response = await fetch(geminiEndpoint, {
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

  console.log("Generuji tréninkový plán pomocí Gemini 3.5 Flash...");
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
