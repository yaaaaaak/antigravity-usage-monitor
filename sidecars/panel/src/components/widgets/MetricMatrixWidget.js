/**
 * @fileoverview Standalone decoupled Metric Matrix Widget (`MetricMatrixWidget.js`).
 * Renders 1..4 user-selected telemetry cells dynamically via `metricRegistry.js`.
 */

import { defineComponent } from '../../core/component.js';
import {
  h,
  patchAttr,
  patchClasses,
  patchKeyedList,
  patchStyleVar,
  patchText,
} from '../../core/domPatch.js';
import { createSvgIcon, patchSvgIcon } from '../../icons/SvgIcon.js';
import { getEffectiveLocale, t } from '../../i18n/index.js';
import { resolveOverviewMetricCell } from '../../registries/metricRegistry.js';
import {
  normalizeClientOverviewMetrics,
  resolveScopedConversation,
} from '../../store/telemetryStore.js';
import { uiStore } from '../../store/uiStore.js';

export const MetricMatrixWidget = defineComponent({
  name: 'MetricMatrixWidget',
  setup({ props }) {
    const getCtxAgentId =
      typeof props?.getCtxAgentId === 'function'
        ? props.getCtxAgentId
        : () => uiStore.getState().ctxInspectorAgentId;
    const matrixEl = h('section', {
      className: 'telemetry-matrix',
      'aria-label': t('module.metrics'),
      'data-cols': '4',
    });
    patchStyleVar(matrixEl, '--matrix-cols', '4');

    const tipTitleEl = h('div', { className: 'step-anomaly-tip-title' });
    const tipSubEl = h('div', { className: 'step-anomaly-tip-sub text-mono', hidden: true });
    const tipHeadEl = h('div', { className: 'step-anomaly-tip-head' }, [tipTitleEl, tipSubEl]);
    const tipListEl = h('div', { className: 'step-anomaly-tip-list' });
    const tipHintEl = h('div', { className: 'step-anomaly-tip-hint', hidden: true });
    const tipEl = h(
      'div',
      {
        className: 'step-anomaly-tip is-timing',
        role: 'tooltip',
        hidden: true,
      },
      [tipHeadEl, tipListEl, tipHintEl]
    );
    const wrapEl = h('div', { className: 'telemetry-matrix-wrap' }, [matrixEl, tipEl]);

    let activeTipAnchor = null;

    function positionMatrixTip(anchorEl) {
      if (
        typeof wrapEl.getBoundingClientRect !== 'function' ||
        typeof anchorEl?.getBoundingClientRect !== 'function'
      ) {
        return;
      }
      const wrapRect = wrapEl.getBoundingClientRect();
      const anchorRect = anchorEl.getBoundingClientRect();
      if (!(wrapRect.width > 0 && anchorRect.width > 0)) return;
      const tipW = tipEl.offsetWidth || 220;
      const topPx = Math.round(anchorRect.bottom - wrapRect.top + 6);
      const maxLeft = Math.max(0, Math.round(wrapRect.width - tipW - 4));
      const leftPx = Math.min(maxLeft, Math.max(0, Math.round(anchorRect.left - wrapRect.left)));
      tipEl.style.top = `${topPx}px`;
      tipEl.style.left = `${leftPx}px`;
    }

    function hideMatrixTip() {
      activeTipAnchor = null;
      patchAttr(tipEl, 'hidden', true);
    }

    function showMatrixTip(anchorEl, diag) {
      if (!anchorEl || !diag || !diag.title) {
        hideMatrixTip();
        return;
      }
      activeTipAnchor = anchorEl;
      patchText(tipTitleEl, diag.title);
      patchAttr(tipSubEl, 'hidden', !diag.sub);
      if (diag.sub) patchText(tipSubEl, diag.sub);

      while (tipListEl.firstChild) {
        tipListEl.removeChild(tipListEl.firstChild);
      }
      const rows = Array.isArray(diag.rows) ? diag.rows : [];
      for (const row of rows) {
        tipListEl.appendChild(
          h('div', { className: 'step-anomaly-tip-item' }, [
            h('div', { className: 'step-anomaly-tip-row is-kv' }, [
              h('span', { className: 'step-anomaly-tip-k', text: row.text }),
              h('span', {
                className: `step-anomaly-tip-v text-mono${row.toneClass ? ` ${row.toneClass}` : ''}`,
                text: row.value,
              }),
            ]),
          ])
        );
      }
      patchAttr(tipListEl, 'hidden', rows.length === 0);
      patchAttr(tipHintEl, 'hidden', !diag.hint);
      if (diag.hint) patchText(tipHintEl, diag.hint);

      patchAttr(tipEl, 'hidden', false);
      positionMatrixTip(anchorEl);
    }

    function createMetricCellNode() {
      const labelSpan = h('span', { text: '—' });
      const iconSvg = createSvgIcon('pulse', { size: 11 });
      const valueEl = h('strong', { className: 'cell-value', text: '—' });
      const valueSepEl = h('span', { className: 'cell-value-sep', text: '|', hidden: true });
      const valueExtraEl = h('span', { className: 'cell-value-extra', hidden: true });
      const valueRowEl = h('div', { className: 'cell-value-row' }, [
        valueEl,
        valueSepEl,
        valueExtraEl,
      ]);
      const subEl = h('span', { className: 'cell-sub', text: '—' });
      const el = h('div', { className: 'matrix-cell' }, [
        h('div', { className: 'cell-label' }, [labelSpan, iconSvg]),
        valueRowEl,
        subEl,
      ]);
      return {
        el,
        refs: { el, labelSpan, iconSvg, valueEl, valueSepEl, valueExtraEl, subEl, tip: null },
      };
    }

    function update({ data } = {}) {
      patchAttr(matrixEl, 'aria-label', t('module.metrics'));
      const metricKeys = normalizeClientOverviewMetrics(data?.settings?.overviewMetrics);
      const colCount = Math.max(1, Math.min(4, metricKeys.length));
      patchAttr(matrixEl, 'data-cols', String(colCount));
      patchStyleVar(matrixEl, '--matrix-cols', String(colCount));

      const { hasSubagents, scopedConv, ctxAgent } = resolveScopedConversation(
        data,
        'all',
        getCtxAgentId(),
        true
      );
      const active = scopedConv || data?.activeConversation || {};
      const ctx = ctxAgent?.context || active.context || {};
      const quotas = data?.quotas || {};
      const settings = data?.settings || {};
      const locale = getEffectiveLocale();

      const cells = metricKeys.map((key) =>
        resolveOverviewMetricCell(key, {
          active,
          ctx,
          quotas,
          settings,
          hasSubagents,
        })
      );

      let activeTipRefreshed = false;
      patchKeyedList(matrixEl, cells, {
        keyFn: (cell) => cell.key,
        sigFn: (cell) => {
          const tipSig = cell.tip
            ? `${cell.tip.title}|${cell.tip.sub}|${(cell.tip.rows || []).map((r) => `${r.text}=${r.value}`).join(';')}`
            : '';
          return `${locale}:${cell.key}:${cell.label}:${cell.icon}:${cell.isPulsing}:${cell.valueClass}:${cell.valueText}:${cell.valueExtraText || ''}:${tipSig}:${cell.subClass}:${cell.subText}`;
        },
        createRow: createMetricCellNode,
        updateRow: (refs, cell) => {
          patchText(refs.labelSpan, cell.label);
          patchSvgIcon(refs.iconSvg, cell.icon);
          refs.iconSvg.setAttribute('width', String(cell.iconSize));
          refs.iconSvg.setAttribute('height', String(cell.iconSize));
          patchClasses(refs.iconSvg, { 'is-pulsing': Boolean(cell.isPulsing) });
          patchAttr(refs.valueEl, 'class', cell.valueClass);
          patchText(refs.valueEl, cell.valueText);
          const hasExtra = Boolean(cell.valueExtraText);
          patchAttr(refs.valueSepEl, 'hidden', !hasExtra);
          patchText(refs.valueExtraEl, cell.valueExtraText || '');
          patchAttr(refs.valueExtraEl, 'hidden', !hasExtra);
          refs.tip = cell.tip || null;
          if (refs.tip) {
            refs.el.onmouseenter = () => showMatrixTip(refs.el, refs.tip);
            refs.el.onmouseleave = hideMatrixTip;
            if (activeTipAnchor === refs.el && !tipEl.hasAttribute('hidden')) {
              showMatrixTip(refs.el, refs.tip);
              activeTipRefreshed = true;
            }
          } else {
            refs.el.onmouseenter = null;
            refs.el.onmouseleave = null;
            if (activeTipAnchor === refs.el) {
              hideMatrixTip();
            }
          }
          patchAttr(refs.subEl, 'class', cell.subClass);
          patchText(refs.subEl, cell.subText);
        },
      });
      if (activeTipAnchor && !activeTipRefreshed && !tipEl.hasAttribute('hidden')) {
        if (!activeTipAnchor.isConnected) {
          hideMatrixTip();
        }
      }
    }

    // Initialize default 4-cell skeleton so hover/overview has zero initial height jump
    update({ data: null });

    return {
      el: wrapEl,
      refs: { update, matrixEl, tipEl },
    };
  },
});
