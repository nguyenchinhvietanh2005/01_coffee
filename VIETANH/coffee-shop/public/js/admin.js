function parseAdminCharts() {
	const el = document.getElementById('adminChartsData');
	if (!el) return null;
	const raw = el.getAttribute('data-json');
	if (!raw) return null;
	try {
		const decoded = decodeURIComponent(raw);
		return JSON.parse(decoded);
	} catch (e) {
		return null;
	}
}

function moneyFmt(v) {
	try {
		return Math.round((Number(v) || 0)).toLocaleString('vi-VN');
	} catch (e) {
		return String(v || 0);
	}
}

function initAdminRevenueCharts() {
	const charts = parseAdminCharts();
	if (!charts) return;
	if (!window.Chart) {
		console.warn('Chart.js not loaded; charts disabled');
		return;
	}

	const daily = charts.daily || { labels: [], revenue: [], orders: [] };
	const monthly = charts.monthly || { labels: [], revenue: [] };

	const makeBar = (elId, labels, data, label, color) => {
		const el = document.getElementById(elId);
		if (!el) return;
		const ctx = el.getContext ? el.getContext('2d') : null;
		if (!ctx) {
			console.warn(`Chart canvas context unavailable: ${elId}`);
			return;
		}
		// eslint-disable-next-line no-new
		new Chart(ctx, {
			type: 'bar',
			data: {
				labels,
				datasets: [{
					label,
					data,
					backgroundColor: color,
					borderColor: color,
					borderWidth: 1,
					borderRadius: 8,
					maxBarThickness: 28
				}]
			},
			options: {
				responsive: true,
				maintainAspectRatio: false,
				plugins: {
					legend: { display: false },
					tooltip: {
						callbacks: {
							label: (ctx) => `${label}: ${moneyFmt(ctx.raw)}`
						}
					}
				},
				scales: {
					x: { grid: { display: false } },
					y: {
						beginAtZero: true,
						ticks: { callback: (v) => moneyFmt(v) }
					}
				}
			}
		});
	};

	const makeLine = (elId, labels, data, label, color) => {
		const el = document.getElementById(elId);
		if (!el) return;
		const ctx = el.getContext ? el.getContext('2d') : null;
		if (!ctx) {
			console.warn(`Chart canvas context unavailable: ${elId}`);
			return;
		}
		// eslint-disable-next-line no-new
		new Chart(ctx, {
			type: 'line',
			data: {
				labels,
				datasets: [{
					label,
					data,
					borderColor: color,
					backgroundColor: color,
					tension: 0.25,
					pointRadius: 2.5,
					fill: false
				}]
			},
			options: {
				responsive: true,
				maintainAspectRatio: false,
				plugins: { legend: { display: false } },
				scales: {
					x: { grid: { display: false } },
					y: { beginAtZero: true }
				}
			}
		});
	};

	makeBar('revDaily', daily.labels || [], daily.revenue || [], 'Doanh thu (VND)', 'rgba(106,58,25,0.85)');
	makeBar('revMonthly', monthly.labels || [], monthly.revenue || [], 'Doanh thu (VND)', 'rgba(180,122,59,0.85)');
	makeLine('ordersDaily', daily.labels || [], daily.orders || [], 'Số đơn', 'rgba(47,26,13,0.70)');

	const daySel = document.getElementById('chartDays');
	const monthSel = document.getElementById('chartMonths');
	const applyRange = () => {
		try {
			const url = new URL(window.location.href);
			if (daySel && daySel.value) url.searchParams.set('days', daySel.value);
			if (monthSel && monthSel.value) url.searchParams.set('months', monthSel.value);
			if (!url.searchParams.get('status')) {
				url.searchParams.set('status', charts.statusFilter || 'completed');
			}
			window.location.href = url.toString();
		} catch (e) {
			// ignore
		}
	};
	if (daySel) daySel.addEventListener('change', applyRange);
	if (monthSel) monthSel.addEventListener('change', applyRange);
}

if (document.readyState === 'loading') {
	document.addEventListener('DOMContentLoaded', initAdminRevenueCharts);
} else {
	initAdminRevenueCharts();
}
