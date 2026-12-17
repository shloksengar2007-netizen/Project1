const storageKey = "gateway_admin_key";
const adminKeyInput = document.getElementById("adminKeyInput");
const statusBanner = document.getElementById("statusBanner");

adminKeyInput.value = sessionStorage.getItem(storageKey) || "";

function showBanner(msg, isError = false) {
  statusBanner.textContent = msg;
  statusBanner.className = isError ? "banner error" : "banner";
}

function hideBanner() {
  statusBanner.className = "banner hidden";
}

function adminHeaders() {
  const key = adminKeyInput.value.trim();
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${key}`,
  };
}

async function apiJson(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: { ...adminHeaders(), ...(options.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error?.message || `HTTP ${res.status}`);
  }
  return data;
}

async function loadDashboard() {
  const key = adminKeyInput.value.trim();
  if (!key) {
    showBanner("Enter ADMIN_API_KEY to manage teams, budgets, and reports.");
    return;
  }
  sessionStorage.setItem(storageKey, key);
  hideBanner();

  try {
    const [teamsData, costData, cfgData] = await Promise.all([
      apiJson("/admin/teams"),
      apiJson("/admin/reports/cost?days=30"),
      apiJson("/admin/config"),
    ]);

    document.getElementById("kpiRequests").textContent = String(costData.summary.totalRequests);
    document.getElementById("kpiCacheRate").textContent =
      `${Math.round((cfgData.cache.hitRate || 0) * 100)}%`;
    document.getElementById("kpiSpend").textContent =
      `$${costData.summary.totalCostUsd.toFixed(4)}`;
    document.getElementById("kpiSaved").textContent =
      `$${costData.summary.estimatedSavedUsd.toFixed(4)}`;

    const teamsBody = document.getElementById("teamsBody");
    teamsBody.innerHTML = teamsData.teams
      .map(
        (t) => `<tr>
          <td><strong>${t.name}</strong><br><span class="muted">${t.id}</span></td>
          <td>${t.rateLimit.remaining}/${t.rpmLimit}</td>
          <td>$${t.monthlySpendUsd.toFixed(4)} / $${t.monthlyBudgetUsd.toFixed(2)}</td>
          <td>${t.dailyTokensUsed} / ${t.dailyTokenLimit}</td>
          <td>${t.enabled ? "Active" : "Disabled"}</td>
        </tr>`,
      )
      .join("");

    const costBody = document.getElementById("costModelBody");
    costBody.innerHTML = costData.byModel.length
      ? costData.byModel
          .map(
            (m) => `<tr>
              <td>${m.key}</td>
              <td>${m.requests}</td>
              <td>${m.cacheHits}</td>
              <td>${m.tokensIn} / ${m.tokensOut}</td>
              <td>$${m.costUsd.toFixed(6)}</td>
              <td>$${m.estimatedSavedUsd.toFixed(6)}</td>
            </tr>`,
          )
          .join("")
      : `<tr><td colspan="6" class="muted">No requests recorded yet.</td></tr>`;

    document.getElementById("circuitsList").innerHTML = cfgData.providers.circuits
      .map(
        (c) => `<div class="circuit-row">
          <span>${c.provider} (failures: ${c.failureCount})</span>
          <span class="badge ${c.state}">${c.state}</span>
        </div>`,
      )
      .join("");

    document.getElementById("primarySelect").value = cfgData.providers.primaryProvider || "";
    document.getElementById("fallbackInput").value =
      (cfgData.providers.fallbackProviders || []).join(",");
    document.getElementById("cacheToggle").checked = Boolean(cfgData.cache.enabled);
    document.getElementById("safetyToggle").checked = Boolean(cfgData.safety.enabled);
    document.getElementById("injectionToggle").checked = Boolean(cfgData.safety.blockInjection);
    document.getElementById("piiToggle").checked = Boolean(cfgData.safety.redactPii);
  } catch (err) {
    showBanner(err.message, true);
  }
}

document.getElementById("connectBtn").addEventListener("click", loadDashboard);
document.getElementById("refreshBtn").addEventListener("click", loadDashboard);

document.getElementById("teamForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    const payload = {
      id: document.getElementById("teamId").value.trim(),
      name: document.getElementById("teamName").value.trim(),
    };
    const key = document.getElementById("teamKey").value.trim();
    const budget = document.getElementById("teamBudget").value;
    const rpm = document.getElementById("teamRpm").value;
    const daily = document.getElementById("teamDailyTokens").value;
    if (key) payload.apiKey = key;
    if (budget) payload.monthlyBudgetUsd = Number(budget);
    if (rpm) payload.rpmLimit = Number(rpm);
    if (daily) payload.dailyTokenLimit = Number(daily);

    await apiJson("/admin/teams", { method: "POST", body: JSON.stringify(payload) });
    showBanner(`Saved team '${payload.id}'.`);
    await loadDashboard();
  } catch (err) {
    showBanner(err.message, true);
  }
});

document.getElementById("configForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    const primary = document.getElementById("primarySelect").value || null;
    const fallbackProviders = document
      .getElementById("fallbackInput")
      .value.split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    await apiJson("/admin/config", {
      method: "PATCH",
      body: JSON.stringify({
        primaryProvider: primary,
        fallbackProviders,
        cacheEnabled: document.getElementById("cacheToggle").checked,
        safety: {
          enabled: document.getElementById("safetyToggle").checked,
          blockInjection: document.getElementById("injectionToggle").checked,
          redactPii: document.getElementById("piiToggle").checked,
        },
      }),
    });
    showBanner("Updated routing, cache, and safety configuration.");
    await loadDashboard();
  } catch (err) {
    showBanner(err.message, true);
  }
});

document.getElementById("clearCacheBtn").addEventListener("click", async () => {
  try {
    const res = await apiJson("/admin/cache/clear", { method: "POST" });
    showBanner(`Cleared ${res.cleared} cached entries.`);
    await loadDashboard();
  } catch (err) {
    showBanner(err.message, true);
  }
});

document.getElementById("csvBtn").addEventListener("click", async () => {
  try {
    const res = await fetch("/admin/reports/cost?format=csv", {
      headers: adminHeaders(),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "cost-attribution.csv";
    a.click();
    URL.revokeObjectURL(url);
  } catch (err) {
    showBanner(err.message, true);
  }
});

document.getElementById("testerForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const out = document.getElementById("testOutput");
  out.textContent = "Sending request...";
  try {
    const teamKey = document.getElementById("testTeamKey").value.trim();
    const model = document.getElementById("testModel").value;
    const prompt = document.getElementById("testPrompt").value;
    const res = await fetch("/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${teamKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: prompt }],
      }),
    });
    const headers = {
      provider: res.headers.get("x-gateway-provider"),
      model: res.headers.get("x-gateway-model"),
      routingTier: res.headers.get("x-gateway-routing-tier"),
      cache: res.headers.get("x-gateway-cache"),
      safety: res.headers.get("x-gateway-safety"),
      costUsd: res.headers.get("x-gateway-cost-usd"),
    };
    const body = await res.json();
    out.textContent = JSON.stringify({ status: res.status, headers, body }, null, 2);
    if (adminKeyInput.value.trim()) loadDashboard();
  } catch (err) {
    out.textContent = `Error: ${err.message}`;
  }
});

if (adminKeyInput.value.trim()) {
  loadDashboard();
}
