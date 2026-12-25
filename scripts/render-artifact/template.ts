import type {
  EvalArtifactManifest,
  EvalBadge,
  EvalBadgeTone,
  EvalKpi,
  EvalPanel,
  EvalRow,
} from "./schema.ts";

export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function toneClass(tone: EvalBadgeTone | undefined, fallback: EvalBadgeTone) {
  return `badge--${tone ?? fallback}`;
}

function renderBadge(badge: EvalBadge): string {
  const cls = toneClass(badge.tone, "secondary");
  return `<span class="badge ${cls}">${escapeHtml(badge.label)}</span>`;
}

function renderKpiCard(kpi: EvalKpi): string {
  const accentTone = kpi.accentTone ?? "success";
  const accentHtml = kpi.accent
    ? `<span class="kpi-accent kpi-accent--${accentTone}">${escapeHtml(kpi.accent)}</span>`
    : "";
  return `<section class="card kpi-card">
	<div class="card-header kpi-header">
		<span class="kpi-label">${escapeHtml(kpi.label)}</span>
	</div>
	<div class="card-content kpi-content">
		<div class="kpi-value-row">
			<span class="kpi-value">${escapeHtml(kpi.value)}</span>
			${accentHtml}
		</div>
		<p class="kpi-subtext">${escapeHtml(kpi.subtext)}</p>
	</div>
</section>`;
}

function renderRow(row: EvalRow): string {
  const statusTone = row.statusTone ?? "secondary";
  const barTone = statusTone === "warning" ? "bar-fill--warning" : "bar-fill--success";
  const pct =
    row.ratio === undefined ? null : Math.max(0, Math.min(100, Math.round(row.ratio * 1000) / 10));
  const progressHtml =
    pct === null
      ? `<span class="bar-spacer"></span>`
      : `<span class="bar-track" aria-hidden="true"><span class="bar-fill ${barTone}" style="width: ${pct}%"></span></span>`;

  return `<tr>
	<td class="col-suite">
		<div class="suite-name">${escapeHtml(row.suite)}</div>
		<div class="suite-detail">${escapeHtml(row.detail)}</div>
	</td>
	<td class="col-mode">
		<span class="badge badge--outline">${escapeHtml(row.mode)}</span>
	</td>
	<td class="col-score">
		<div class="score-cell">
			<span class="score-text">${escapeHtml(row.score)}</span>
			${progressHtml}
		</div>
	</td>
	<td class="col-status">
		<span class="badge ${toneClass(statusTone, "secondary")}">${escapeHtml(row.statusLabel)}</span>
	</td>
</tr>`;
}

function renderPanel(panel: EvalPanel): string {
  const metaHtml = panel.metaBadge
    ? `<span class="badge badge--secondary">${escapeHtml(panel.metaBadge)}</span>`
    : "";
  const rowsHtml = panel.rows.map(renderRow).join("\n");
  return `<section class="card panel-card">
	<div class="card-header panel-header">
		<h2 class="card-title">${escapeHtml(panel.title)}</h2>
		${metaHtml}
	</div>
	<div class="card-content panel-content">
		<table class="data-table">
			<thead>
				<tr>
					<th class="col-suite">Suite</th>
					<th class="col-mode">Mode</th>
					<th class="col-score">Score</th>
					<th class="col-status">Status</th>
				</tr>
			</thead>
			<tbody>
				${rowsHtml}
			</tbody>
		</table>
	</div>
</section>`;
}

export function renderEvalArtifactHtml(manifest: EvalArtifactManifest): string {
  const badgesHtml = manifest.badges.map(renderBadge).join("\n");
  const kpisHtml = manifest.kpis.map(renderKpiCard).join("\n");
  const panelsHtml = manifest.panels.map(renderPanel).join("\n");
  const metaLine = manifest.runtimeBadge
    ? `commit ${manifest.commit} · ${manifest.runtimeBadge}`
    : `commit ${manifest.commit}`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(manifest.title)}</title>
<style>
	:root {
		--background: #09090b;
		--foreground: #fafafa;
		--card: #111113;
		--card-foreground: #fafafa;
		--muted: #18181b;
		--muted-foreground: #a1a1aa;
		--border: #27272a;
		--primary: #3b82f6;
		--primary-soft: rgba(59, 130, 246, 0.14);
		--secondary: #27272a;
		--secondary-foreground: #e4e4e7;
		--success: #22c55e;
		--success-soft: rgba(34, 197, 94, 0.14);
		--warning: #f59e0b;
		--warning-soft: rgba(245, 158, 11, 0.14);
		--radius: 10px;
		--font-sans: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
		--font-mono: ui-monospace, SFMono-Regular, "JetBrains Mono", Menlo, Monaco, Consolas, monospace;
	}

	* {
		box-sizing: border-box;
		margin: 0;
		padding: 0;
	}

	html,
	body {
		background: var(--background);
		color: var(--foreground);
		font-family: var(--font-sans);
		-webkit-font-smoothing: antialiased;
	}

	.shell {
		width: 1280px;
		height: 660px;
		padding: 22px 28px 18px;
		display: flex;
		flex-direction: column;
		gap: 14px;
		justify-content: space-between;
	}

	.top-header {
		display: flex;
		align-items: flex-start;
		justify-content: space-between;
		gap: 20px;
	}

	.title-group {
		display: flex;
		flex-direction: column;
		gap: 6px;
		min-width: 0;
	}

	.title-row {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 8px;
	}

	.page-title {
		font-size: 20px;
		font-weight: 700;
		letter-spacing: -0.02em;
		color: var(--foreground);
		margin-right: 4px;
	}

	.page-subtitle {
		font-size: 12.5px;
		color: var(--muted-foreground);
		line-height: 1.4;
	}

	.meta-group {
		display: flex;
		flex-direction: column;
		align-items: flex-end;
		gap: 6px;
		flex-shrink: 0;
	}

	.meta-date {
		font-size: 11.5px;
		color: var(--muted-foreground);
		font-family: var(--font-mono);
	}

	.separator {
		height: 1px;
		width: 100%;
		background: var(--border);
	}

	.kpi-grid {
		display: grid;
		grid-template-columns: repeat(4, minmax(0, 1fr));
		gap: 14px;
	}

	.panels-grid {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 14px;
		flex: 1;
	}

	.card {
		background: var(--card);
		color: var(--card-foreground);
		border: 1px solid var(--border);
		border-radius: var(--radius);
		display: flex;
		flex-direction: column;
		overflow: hidden;
	}

	.card-header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
	}

	.kpi-card {
		padding: 14px 16px;
		gap: 8px;
	}

	.kpi-label {
		font-size: 11.5px;
		font-weight: 500;
		color: var(--muted-foreground);
	}

	.kpi-content {
		display: flex;
		flex-direction: column;
		gap: 5px;
	}

	.kpi-value-row {
		display: flex;
		align-items: baseline;
		gap: 8px;
	}

	.kpi-value {
		font-size: 24px;
		font-weight: 700;
		letter-spacing: -0.025em;
		font-family: var(--font-mono);
		color: var(--foreground);
	}

	.kpi-accent {
		font-size: 12.5px;
		font-weight: 600;
		font-family: var(--font-mono);
	}

	.kpi-accent--success {
		color: var(--success);
	}

	.kpi-accent--warning {
		color: var(--warning);
	}

	.kpi-accent--primary {
		color: var(--primary);
	}

	.kpi-accent--secondary,
	.kpi-accent--muted {
		color: var(--muted-foreground);
	}

	.kpi-subtext {
		font-size: 11px;
		color: var(--muted-foreground);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}

	.panel-header {
		padding: 13px 16px;
		border-bottom: 1px solid var(--border);
	}

	.card-title {
		font-size: 13.5px;
		font-weight: 600;
		letter-spacing: -0.01em;
		color: var(--foreground);
	}

	.panel-content {
		padding: 2px 16px 8px;
		flex: 1;
	}

	.data-table {
		width: 100%;
		border-collapse: collapse;
		font-size: 12px;
	}

	.data-table thead th {
		text-align: left;
		font-size: 10px;
		font-weight: 600;
		text-transform: uppercase;
		letter-spacing: 0.06em;
		color: var(--muted-foreground);
		padding: 10px 6px 8px;
		border-bottom: 1px solid var(--border);
	}

	.data-table tbody td {
		padding: 8px 6px;
		border-bottom: 1px solid var(--border);
		vertical-align: middle;
	}

	.data-table tbody tr:last-child td {
		border-bottom: none;
	}

	.col-suite {
		width: 49%;
	}

	.col-mode {
		width: 11%;
		text-align: center;
	}

	.data-table thead th.col-mode,
	.data-table thead th.col-status {
		text-align: center;
	}

	.data-table thead th.col-score {
		text-align: right;
		padding-right: 62px;
	}

	.col-score {
		width: 27%;
	}

	.col-status {
		width: 13%;
		text-align: center;
	}

	.suite-name {
		font-size: 12px;
		font-weight: 600;
		color: var(--foreground);
		line-height: 1.3;
	}

	.suite-detail {
		font-size: 10.5px;
		color: var(--muted-foreground);
		margin-top: 2px;
		line-height: 1.3;
	}

	.score-cell {
		display: flex;
		align-items: center;
		justify-content: flex-end;
		gap: 8px;
	}

	.score-text {
		font-family: var(--font-mono);
		font-size: 11.5px;
		font-weight: 500;
		color: var(--foreground);
		white-space: nowrap;
	}

	.bar-track {
		width: 48px;
		height: 5px;
		background: var(--secondary);
		border-radius: 999px;
		overflow: hidden;
		flex-shrink: 0;
		display: inline-flex;
	}

	.bar-fill {
		height: 100%;
		border-radius: 999px;
	}

	.bar-fill--success {
		background: var(--success);
	}

	.bar-fill--warning {
		background: var(--warning);
	}

	.bar-spacer {
		width: 48px;
		height: 5px;
		display: inline-block;
		flex-shrink: 0;
	}

	.badge {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		padding: 2px 8px;
		border-radius: 999px;
		font-size: 10.5px;
		font-weight: 600;
		font-family: var(--font-mono);
		line-height: 1.3;
		white-space: nowrap;
		border: 1px solid transparent;
	}

	.badge--primary {
		background: var(--primary-soft);
		color: #93c5fd;
		border-color: rgba(59, 130, 246, 0.35);
	}

	.badge--success {
		background: var(--success-soft);
		color: #4ade80;
		border-color: rgba(34, 197, 94, 0.35);
	}

	.badge--warning {
		background: var(--warning-soft);
		color: #fbbf24;
		border-color: rgba(245, 158, 11, 0.35);
	}

	.badge--secondary {
		background: var(--muted);
		color: var(--secondary-foreground);
		border-color: var(--border);
	}

	.badge--muted {
		background: transparent;
		color: var(--muted-foreground);
		border-color: var(--border);
	}

	.badge--outline {
		background: transparent;
		color: var(--muted-foreground);
		border-color: var(--border);
		font-weight: 500;
	}

	.footer {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 16px;
		font-family: var(--font-mono);
		font-size: 10.5px;
		color: var(--muted-foreground);
	}
</style>
</head>
<body>
	<main class="shell">
		<header class="top-header">
			<div class="title-group">
				<div class="title-row">
					<h1 class="page-title">${escapeHtml(manifest.title)}</h1>
					${badgesHtml}
				</div>
				<p class="page-subtitle">${escapeHtml(manifest.subtitle)}</p>
			</div>
			<div class="meta-group">
				<span class="badge badge--secondary">${escapeHtml(metaLine)}</span>
				<span class="meta-date">Captured ${escapeHtml(manifest.capturedDate)}</span>
			</div>
		</header>

		<div class="separator" role="separator"></div>

		<section class="kpi-grid" aria-label="Evaluation summary metrics">
			${kpisHtml}
		</section>

		<section class="panels-grid" aria-label="Evaluation suite breakdowns">
			${panelsHtml}
		</section>

		<div class="separator" role="separator"></div>

		<footer class="footer">
			<span>${escapeHtml(manifest.footerLeft)}</span>
			<span>${escapeHtml(manifest.footerRight)}</span>
		</footer>
	</main>
</body>
</html>
`;
}
