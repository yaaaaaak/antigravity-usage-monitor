/**
 * @fileoverview Preferences Tab 3: `SettingsOtherTab.js` ("其他").
 * Houses Model Identifier Formatting, Quota Reservation Estimation,
 * Local Trajectory Cache Rebuild, Settings Backup/Restore, and Two-Step Factory Preference Reset.
 */

import { defineComponent } from '../../core/component.js';
import { h, patchAttr, patchClasses, patchText } from '../../core/domPatch.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import { setI18nLanguage, t } from '../../i18n/index.js';
import {
  buildExportableSettingsJson,
  parseImportedSettingsJson,
} from '../../core/settingsBackup.js';
import {
  copyTextWithFeedback,
  exportTextFileWithFeedback,
} from '../../core/fileExportClient.js';
import {
  fetchQuotaReservationLog,
  normalizeClientExperimentalQuotaReservation,
  normalizeClientModelDisplayMode,
  normalizeClientOrchestratorIdMode,
  rebuildTrajectoryCache,
  resetAllSettings,
  saveSettingsPatch,
} from '../../store/telemetryStore.js';
import { CustomSelect } from '../../components/ui/CustomSelect.js';
import { ToggleSwitch } from '../../components/ui/ToggleSwitch.js';

function formatQuotaReservationLogForClipboard(snapshot) {
  const safe = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const buckets = Array.isArray(safe.buckets) ? safe.buckets : [];
  const events = Array.isArray(safe.events) ? safe.events : [];
  const bucketLines = buckets.map((b) => `    ${JSON.stringify(b)}`).join(',\n');
  const eventLines = events.map((e) => `    ${JSON.stringify(e)}`).join(',\n');
  return [
    '{',
    `  "generatedAt": ${JSON.stringify(safe.generatedAt || new Date().toISOString())},`,
    `  "count": ${events.length},`,
    `  "buckets": [${bucketLines ? `\n${bucketLines}\n  ` : ''}],`,
    `  "events": [${eventLines ? `\n${eventLines}\n  ` : ''}]`,
    '}',
  ].join('\n');
}

function getStepModelDisplayOptions() {
  return [
    { value: 'short', label: t('settings.oth.modelShort') },
    { value: 'upstream', label: t('settings.oth.modelUpstream') },
    { value: 'upstream_compact', label: t('settings.oth.modelUpstreamCompact') },
  ];
}

function getOrchestratorIdDisplayOptions() {
  return [
    { value: 'compact', label: t('settings.oth.orchCompact') },
    { value: 'full', label: t('settings.oth.orchFull') },
  ];
}

export const SettingsOtherTab = defineComponent({
  name: 'SettingsOtherTab',
  setup({ onCleanup }) {
    let draftModelDisplayMode = 'short';
    let draftOrchestratorIdMode = 'compact';
    let draftExperimentalQuotaReservation = true;
    let latestSettings = null;
    let modelTimer = null;
    let expTimer = null;
    let maintTimer = null;
    let resetConfirmTimer = null;
    let resetConfirmArmed = false;
    let isRebuilding = false;
    let isResetting = false;

    const modelStatusText = h('span', {
      className: 'text-muted',
      style: 'font-size: var(--fs-md);',
      text: '',
    });
    const expStatusText = h('span', {
      className: 'text-muted',
      style: 'font-size: var(--fs-md);',
      text: '',
    });
    const maintStatusText = h('span', {
      className: 'text-muted settings-panel-status',
      text: '',
    });

    function showExpFeedback(text, autoClearMs = 1500) {
      if (expTimer) {
        clearTimeout(expTimer);
        expTimer = null;
      }
      patchText(expStatusText, text);
      if (text && autoClearMs > 0) {
        expTimer = setTimeout(() => {
          expTimer = null;
          patchText(expStatusText, '');
        }, autoClearMs);
      }
    }

    function showModelFeedback(text, autoClearMs = 1500) {
      if (modelTimer) {
        clearTimeout(modelTimer);
        modelTimer = null;
      }
      patchText(modelStatusText, text);
      if (text && autoClearMs > 0) {
        modelTimer = setTimeout(() => {
          modelTimer = null;
          patchText(modelStatusText, '');
        }, autoClearMs);
      }
    }

    function showMaintFeedback(text, autoClearMs = 2500) {
      if (maintTimer) {
        clearTimeout(maintTimer);
        maintTimer = null;
      }
      patchText(maintStatusText, text);
      patchAttr(maintStatusText, 'title', text || null);
      if (text && autoClearMs > 0) {
        maintTimer = setTimeout(() => {
          maintTimer = null;
          patchText(maintStatusText, '');
          patchAttr(maintStatusText, 'title', null);
        }, autoClearMs);
      }
    }

    // --- Card 1: 模型标识显示 ---
    const modelCardTitleEl = h('span', { text: t('settings.oth.modelTitle') });
    const modelFormatLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.oth.modelFormat'),
    });
    const orchFormatLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.oth.orchFormat'),
    });

    const stepModelSelect = CustomSelect({
      modelValue: 'short',
      icon: 'table',
      options: getStepModelDisplayOptions(),
      onUpdateModelValue: async (val) => {
        const nextMode = normalizeClientModelDisplayMode(val);
        draftModelDisplayMode = nextMode;
        stepModelSelect.setValue(nextMode);
        showModelFeedback(t('settings.saving'), 0);
        try {
          await saveSettingsPatch({
            modelDisplayMode: nextMode,
            showUpstreamModel: nextMode !== 'short',
          });
          showModelFeedback(t('settings.saved'), 1500);
        } catch {
          if (latestSettings) renderSettings(latestSettings);
          showModelFeedback(t('settings.saveFailed'), 2500);
        }
      },
    });

    const orchestratorIdSelect = CustomSelect({
      modelValue: 'compact',
      icon: 'layers',
      options: getOrchestratorIdDisplayOptions(),
      onUpdateModelValue: async (val) => {
        const nextMode = normalizeClientOrchestratorIdMode(val);
        draftOrchestratorIdMode = nextMode;
        orchestratorIdSelect.setValue(nextMode);
        showModelFeedback(t('settings.saving'), 0);
        try {
          await saveSettingsPatch({ orchestratorIdMode: nextMode });
          showModelFeedback(t('settings.saved'), 1500);
        } catch {
          if (latestSettings) renderSettings(latestSettings);
          showModelFeedback(t('settings.saveFailed'), 2500);
        }
      },
    });

    const modelPanel = h('section', { className: 'panel' }, [
      h('div', { className: 'panel-header' }, [
        h('span', { className: 'panel-title' }, [
          createSvgIcon('sliders', { size: 13 }),
          modelCardTitleEl,
        ]),
        modelStatusText,
      ]),
      h('div', { className: 'form-row' }, [modelFormatLabelEl, stepModelSelect.el]),
      h('div', { className: 'form-row' }, [orchFormatLabelEl, orchestratorIdSelect.el]),
    ]);

    // --- Card 2: 试验性功能 ---
    const expTitleEl = h('span', { text: t('settings.oth.expTitle') });
    const quotaReserveLabelEl = h('span', {
      className: 'settings-action-title',
      text: t('settings.oth.quotaReserveLabel'),
    });
    const quotaReserveBadgeEl = h('span', {
      className: 'settings-experimental-badge',
      text: t('settings.oth.expBadge'),
    });
    const quotaReserveDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.oth.quotaReserveDesc'),
    });
    const quotaReserveLogLabelEl = h('span', {
      className: 'settings-action-title',
      text: t('settings.oth.quotaReserveLogLabel'),
    });
    const quotaReserveLogDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.oth.quotaReserveLogDesc'),
    });
    const exportReserveLogBtnText = h('span', {
      text: t('settings.oth.exportReserveLogBtn'),
    });
    let isExportingReserveLog = false;

    const exportReserveLogBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary',
        onClick: async () => {
          if (isExportingReserveLog) return;
          isExportingReserveLog = true;
          patchAttr(exportReserveLogBtn, 'disabled', true);
          try {
            const snapshot = await fetchQuotaReservationLog();
            const text = formatQuotaReservationLogForClipboard(snapshot);
            const count = Array.isArray(snapshot?.events) ? snapshot.events.length : 0;
            const successMsg =
              count > 0
                ? t('settings.oth.exportReserveLogCopied', { count })
                : t('settings.oth.exportReserveLogEmpty');
            const ok = await copyTextWithFeedback(text, successMsg);
            showExpFeedback(ok ? successMsg : t('settings.oth.exportReserveLogFailed'), 2800);
          } catch {
            showExpFeedback(t('settings.oth.exportReserveLogFailed'), 2800);
          } finally {
            isExportingReserveLog = false;
            patchAttr(exportReserveLogBtn, 'disabled', false);
          }
        },
      },
      [createSvgIcon('copy', { size: 12 }), exportReserveLogBtnText]
    );

    const quotaReserveToggle = ToggleSwitch({
      modelValue: 'on',
      ariaLabelKey: 'settings.oth.quotaReserveLabel',
      preset: 'enable',
      onUpdateModelValue: async (val) => {
        const nextEnabled = val === 'on';
        draftExperimentalQuotaReservation = nextEnabled;
        quotaReserveToggle.setProps({
          modelValue: nextEnabled ? 'on' : 'off',
        });
        showExpFeedback(t('settings.saving'), 0);
        try {
          await saveSettingsPatch({ experimentalQuotaReservation: nextEnabled });
          showExpFeedback(t('settings.saved'), 1500);
        } catch {
          if (latestSettings) renderSettings(latestSettings);
          showExpFeedback(t('settings.saveFailed'), 2500);
        }
      },
    });

    const experimentalPanel = h('section', { className: 'panel', hidden: true }, [
      h('div', { className: 'panel-header' }, [
        h('span', { className: 'panel-title' }, [
          createSvgIcon('pulse', { size: 13 }),
          expTitleEl,
        ]),
        expStatusText,
      ]),
      h('div', { className: 'settings-action-block' }, [
        h('div', { className: 'settings-action-info' }, [
          h('div', { className: 'settings-experimental-label-group' }, [
            quotaReserveLabelEl,
            quotaReserveBadgeEl,
          ]),
          quotaReserveDescEl,
        ]),
        quotaReserveToggle.el,
      ]),
      h('div', { className: 'settings-action-block' }, [
        h('div', { className: 'settings-action-info' }, [
          quotaReserveLogLabelEl,
          quotaReserveLogDescEl,
        ]),
        exportReserveLogBtn,
      ]),
    ]);

    // --- Card 3: 缓存与重置 ---
    const maintTitleEl = h('span', { text: t('settings.oth.maintTitle') });
    const cacheLabelEl = h('span', {
      className: 'settings-action-title',
      text: t('settings.oth.cacheLabel'),
    });
    const cacheDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.oth.cacheDesc'),
    });

    const rebuildBtnText = h('span', { text: t('settings.oth.rebuildBtn') });
    const rebuildCacheBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary',
        onClick: async () => {
          if (isRebuilding) return;
          isRebuilding = true;
          patchAttr(rebuildCacheBtn, 'disabled', true);
          patchText(rebuildBtnText, t('settings.oth.rebuildingBtn'));
          showMaintFeedback(t('settings.oth.rebuildingBtn'), 0);
          try {
            const res = await rebuildTrajectoryCache();
            if (res?.ok !== false) {
              showMaintFeedback(t('settings.oth.rebuildDone'), 2800);
            } else {
              showMaintFeedback(t('settings.oth.rebuildFailed'), 3000);
            }
          } catch {
            showMaintFeedback(t('settings.oth.rebuildFailed'), 3000);
          } finally {
            isRebuilding = false;
            patchAttr(rebuildCacheBtn, 'disabled', false);
            patchText(rebuildBtnText, t('settings.oth.rebuildBtn'));
          }
        },
      },
      [createSvgIcon('refresh', { size: 12 }), rebuildBtnText]
    );

    const resetLabelEl = h('span', {
      className: 'settings-action-title',
      text: t('settings.oth.resetLabel'),
    });
    const resetDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.oth.resetDesc'),
    });

    const resetBtnText = h('span', { text: t('settings.oth.resetAllBtn') });

    function disarmResetConfirm() {
      resetConfirmArmed = false;
      if (resetConfirmTimer) {
        clearTimeout(resetConfirmTimer);
        resetConfirmTimer = null;
      }
      patchClasses(resetAllBtn, { 'btn-danger-confirm': false });
      if (!isResetting) {
        patchText(resetBtnText, t('settings.oth.resetAllBtn'));
      }
    }

    const resetAllBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary',
        onClick: async () => {
          if (isResetting) return;
          if (!resetConfirmArmed) {
            resetConfirmArmed = true;
            patchClasses(resetAllBtn, { 'btn-danger-confirm': true });
            patchText(resetBtnText, t('settings.oth.resetConfirmBtn'));
            if (resetConfirmTimer) clearTimeout(resetConfirmTimer);
            resetConfirmTimer = setTimeout(() => {
              disarmResetConfirm();
            }, 3000);
            return;
          }

          disarmResetConfirm();
          isResetting = true;
          patchAttr(resetAllBtn, 'disabled', true);
          patchText(resetBtnText, t('settings.oth.resettingBtn'));
          showMaintFeedback(t('settings.oth.resettingBtn'), 0);
          try {
            const res = await resetAllSettings();
            setI18nLanguage(res?.settings?.language || 'auto');
            showMaintFeedback(t('settings.oth.resetAllDone'), 2800);
          } catch {
            showMaintFeedback(t('settings.saveFailed'), 2800);
          } finally {
            isResetting = false;
            patchAttr(resetAllBtn, 'disabled', false);
            patchText(resetBtnText, t('settings.oth.resetAllBtn'));
          }
        },
      },
      [resetBtnText]
    );

    const backupLabelEl = h('span', {
      className: 'settings-action-title',
      text: t('settings.oth.backupLabel'),
    });
    const backupDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.oth.backupDesc'),
    });
    const exportJsonBtnText = h('span', { text: t('settings.oth.exportJsonBtn') });
    const importJsonBtnText = h('span', { text: t('settings.oth.importJsonBtn') });
    let isImportingSettings = false;

    async function applyImportedSettingsText(rawText) {
      const parsed = parseImportedSettingsJson(rawText);
      if (!parsed.ok) {
        showMaintFeedback(t('settings.oth.importInvalid'), 3200);
        return false;
      }
      isImportingSettings = true;
      patchAttr(importJsonBtn, 'disabled', true);
      showMaintFeedback(t('settings.saving'), 0);
      try {
        await saveSettingsPatch(parsed.patch);
        if (parsed.patch.language) {
          setI18nLanguage(parsed.patch.language);
        }
        showMaintFeedback(
          t('settings.oth.importDone', { count: parsed.appliedCount }),
          2800
        );
        return true;
      } catch {
        showMaintFeedback(t('settings.saveFailed'), 2800);
        return false;
      } finally {
        isImportingSettings = false;
        patchAttr(importJsonBtn, 'disabled', false);
      }
    }

    const importFileInput = h('input', {
      type: 'file',
      accept: '.json,application/json',
      className: 'settings-hidden-file-input',
      hidden: true,
    });
    importFileInput.addEventListener?.('change', async () => {
      const file = importFileInput.files?.[0];
      importFileInput.value = '';
      if (!file || isImportingSettings) return;
      try {
        const text =
          typeof file.text === 'function' ? await file.text() : String(file.content || '');
        await applyImportedSettingsText(text);
      } catch {
        showMaintFeedback(t('settings.oth.importInvalid'), 3200);
      }
    });

    const exportJsonBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary',
        onClick: async () => {
          const json = buildExportableSettingsJson(latestSettings || {});
          const res = await exportTextFileWithFeedback(
            'antigravity-usage-monitor-settings.json',
            json,
            'application/json;charset=utf-8'
          );
          if (res?.ok) {
            showMaintFeedback(
              res.filePath ? `${t('settings.oth.exportDone')} · ${res.filePath}` : t('settings.oth.exportDone'),
              4200
            );
          }
        },
      },
      [createSvgIcon('download', { size: 12 }), exportJsonBtnText]
    );

    const importJsonBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary',
        onClick: () => {
          if (isImportingSettings) return;
          importFileInput.click?.();
        },
      },
      [createSvgIcon('upload', { size: 12 }), importJsonBtnText]
    );

    const backupActionsWrap = h('div', { className: 'settings-backup-actions' }, [
      exportJsonBtn,
      importJsonBtn,
      importFileInput,
    ]);

    const maintPanel = h('section', { className: 'panel' }, [
      h('div', { className: 'panel-header settings-panel-header' }, [
        h('span', { className: 'panel-title' }, [
          createSvgIcon('refresh', { size: 13 }),
          maintTitleEl,
        ]),
        maintStatusText,
      ]),
      h('div', { className: 'settings-action-block' }, [
        h('div', { className: 'settings-action-info' }, [cacheLabelEl, cacheDescEl]),
        rebuildCacheBtn,
      ]),
      h('div', { className: 'settings-action-block' }, [
        h('div', { className: 'settings-action-info' }, [resetLabelEl, resetDescEl]),
        resetAllBtn,
      ]),
      h('div', { className: 'settings-action-block' }, [
        h('div', { className: 'settings-action-info' }, [backupLabelEl, backupDescEl]),
        backupActionsWrap,
      ]),
    ]);

    const rootEl = h('div', { className: 'settings-tab-stack' }, [
      modelPanel,
      experimentalPanel,
      maintPanel,
    ]);

    function renderSettings(settings) {
      if (!settings) return;
      latestSettings = settings;
      draftModelDisplayMode = normalizeClientModelDisplayMode(
        settings.modelDisplayMode,
        settings.showUpstreamModel
      );
      draftOrchestratorIdMode = normalizeClientOrchestratorIdMode(settings.orchestratorIdMode);
      draftExperimentalQuotaReservation = normalizeClientExperimentalQuotaReservation(
        settings.experimentalQuotaReservation
      );
      stepModelSelect.setProps({
        modelValue: draftModelDisplayMode,
        options: getStepModelDisplayOptions(),
      });
      orchestratorIdSelect.setProps({
        modelValue: draftOrchestratorIdMode,
        options: getOrchestratorIdDisplayOptions(),
      });
      quotaReserveToggle.setProps({
        modelValue: draftExperimentalQuotaReservation ? 'on' : 'off',
      });
    }

    function refreshLabels() {
      patchText(modelCardTitleEl, t('settings.oth.modelTitle'));
      patchText(modelFormatLabelEl, t('settings.oth.modelFormat'));
      patchText(orchFormatLabelEl, t('settings.oth.orchFormat'));
      patchText(expTitleEl, t('settings.oth.expTitle'));
      patchText(quotaReserveLabelEl, t('settings.oth.quotaReserveLabel'));
      patchText(quotaReserveBadgeEl, t('settings.oth.expBadge'));
      patchText(quotaReserveDescEl, t('settings.oth.quotaReserveDesc'));
      patchText(quotaReserveLogLabelEl, t('settings.oth.quotaReserveLogLabel'));
      patchText(quotaReserveLogDescEl, t('settings.oth.quotaReserveLogDesc'));
      patchText(exportReserveLogBtnText, t('settings.oth.exportReserveLogBtn'));
      quotaReserveToggle.setProps({
        modelValue: draftExperimentalQuotaReservation ? 'on' : 'off',
      });
      patchText(maintTitleEl, t('settings.oth.maintTitle'));
      patchText(backupLabelEl, t('settings.oth.backupLabel'));
      patchText(backupDescEl, t('settings.oth.backupDesc'));
      patchText(exportJsonBtnText, t('settings.oth.exportJsonBtn'));
      patchText(importJsonBtnText, t('settings.oth.importJsonBtn'));
      patchText(cacheLabelEl, t('settings.oth.cacheLabel'));
      patchText(cacheDescEl, t('settings.oth.cacheDesc'));
      patchText(resetLabelEl, t('settings.oth.resetLabel'));
      patchText(resetDescEl, t('settings.oth.resetDesc'));

      if (!isRebuilding) {
        patchText(rebuildBtnText, t('settings.oth.rebuildBtn'));
      }
      if (!isResetting) {
        patchText(
          resetBtnText,
          resetConfirmArmed ? t('settings.oth.resetConfirmBtn') : t('settings.oth.resetAllBtn')
        );
      }

      stepModelSelect.setProps({
        modelValue: draftModelDisplayMode,
        options: getStepModelDisplayOptions(),
      });
      orchestratorIdSelect.setProps({
        modelValue: draftOrchestratorIdMode,
        options: getOrchestratorIdDisplayOptions(),
      });
    }

    onCleanup(() => {
      if (modelTimer) clearTimeout(modelTimer);
      if (expTimer) clearTimeout(expTimer);
      if (maintTimer) clearTimeout(maintTimer);
      if (resetConfirmTimer) clearTimeout(resetConfirmTimer);
      stepModelSelect.destroy();
      orchestratorIdSelect.destroy();
      quotaReserveToggle.destroy();
    });

    return {
      el: rootEl,
      refs: {
        stepModelSelect,
        orchestratorIdSelect,
        quotaReserveToggle,
        exportReserveLogBtn,
        rebuildCacheBtn,
        resetAllBtn,
        exportJsonBtn,
        importJsonBtn,
        importFileInput,
        applyImportedSettingsText,
        renderSettings,
        refreshLabels,
      },
    };
  },
});
