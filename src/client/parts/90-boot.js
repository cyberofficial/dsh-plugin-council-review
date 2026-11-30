/*
 * Council Review browser half — bootstrap. Runs last: it applies the queued
 * stylesheets and registers the two contributions defined by the parts before
 * it: the Council Room (10-room.js) and the Settings section (20-settings.js).
 *
 * This part is Lead-owned. It must stay last in filename order.
 */

css(`
.dshCouncilButton{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border-radius:8px;padding:6px 10px;font-size:13px;line-height:18px;cursor:pointer;display:inline-flex;align-items:center;gap:6px;transition:background .12s ease,border-color .12s ease}
.dshCouncilButton:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2)}
.dshCouncilButton:focus-visible{outline:2px solid var(--dsw-alias-border-l4,var(--dsw-alias-border-l2));outline-offset:1px}
.dshCouncilButton:disabled{cursor:default;opacity:.5}
.dshCouncilButtonPrimary{background:var(--dsw-alias-state-success-primary,var(--dsw-alias-label-primary));border-color:transparent;color:var(--dsw-alias-bg-layer-1)}
.dshCouncilButtonGhost{border-color:transparent;background:transparent;padding:4px 6px}
.dshCouncilInput{box-sizing:border-box;width:100%;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border-radius:8px;padding:6px 9px;font-size:13px;line-height:18px}
.dshCouncilInputNumber{max-width:120px}
.dshCouncilInput:focus-visible,.dshCouncilTextarea:focus-visible,.dshCouncilSelect:focus-visible{outline:2px solid var(--dsw-alias-border-l4,var(--dsw-alias-border-l2));outline-offset:1px}
.dshCouncilTextarea{box-sizing:border-box;width:100%;min-height:120px;resize:vertical;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border-radius:8px;padding:9px 10px;font:12px/1.5 var(--ds-font-family-code,monospace)}
.dshCouncilField{display:flex;flex-direction:column;gap:5px;margin:0 0 12px}
.dshCouncilLabel{font-size:13px;font-weight:500;color:var(--dsw-alias-label-primary)}
.dshCouncilHint{margin:2px 0 0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary,var(--dsw-alias-label-primary));opacity:.85}
.dshCouncilPill{display:inline-flex;align-items:center;gap:4px;border-radius:999px;padding:2px 8px;font-size:11px;line-height:16px;font-weight:500;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary,var(--dsw-alias-label-primary));white-space:nowrap}
.dshCouncilPillSuccess{border-color:var(--dsw-alias-state-success-primary,var(--dsw-alias-border-l2));color:var(--dsw-alias-state-success-primary,var(--dsw-alias-label-primary))}
.dshCouncilPillDanger{border-color:var(--dsw-alias-state-error-primary,var(--dsw-alias-label-primary));color:var(--dsw-alias-state-error-primary,var(--dsw-alias-label-primary))}
.dshCouncilPillWarn{border-color:var(--dsw-alias-state-warn-primary,var(--dsw-alias-border-l2));color:var(--dsw-alias-state-warn-primary,var(--dsw-alias-label-primary))}
.dshCouncilPillAccent{border-color:var(--dsw-alias-brand-primary,var(--dsw-alias-border-l3,var(--dsw-alias-border-l2)));color:var(--dsw-alias-brand-primary,var(--dsw-alias-label-primary))}
.dshCouncilSection{display:flex;flex-direction:column;gap:8px;padding:14px 0;border-top:1px solid var(--dsw-alias-border-l1,var(--dsw-alias-border-l2))}
.dshCouncilSection:first-of-type{border-top:none}
.dshCouncilSectionTitle{margin:0;font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary)}
.dshCouncilModal{position:fixed;inset:0;z-index:1200;display:flex;flex-direction:column;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);animation:dshCouncilFade .16s ease}
.dshCouncilModalHead{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 14px;border-bottom:1px solid var(--dsw-alias-border-l2)}
.dshCouncilModalTitleRow{display:flex;align-items:center;gap:8px;min-width:0}
.dshCouncilModalTitle{margin:0;font-size:15px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dshCouncilModalActions{display:flex;align-items:center;gap:6px}
.dshCouncilModalBody{flex:1;min-height:0;overflow:auto;display:flex;flex-direction:column}
@keyframes dshCouncilFade{from{opacity:0}to{opacity:1}}
@media (prefers-reduced-motion: reduce){.dshCouncilModal,.dshCouncilSeat,.dshCouncilDesk,.dshCouncilTallyBarFill{animation:none!important;transition:none!important}}
`) 

/**
 * Mount both halves. `ctx.slots` is the only service needed; every host fact
 * arrives over the plugin's same-origin routes.
 * @param {object} ctx - client plugin context.
 */
function mountCouncil(ctx) {
  ctx.effect(() => {
    const style = document.createElement('style')
    style.setAttribute('data-plugin', 'dsh-plugin-council-review')
    style.textContent = CSS_CHUNKS.join('\n')
    document.head.append(style)
    return () => style.remove()
  }, 'dsh-plugin-council-review: styles')

  registerCouncilRoom(ctx)
  registerCouncilSettings(ctx)
}

return {
  name: 'dsh-plugin-council-review',
  inject: ['slots'],
  apply: mountCouncil,
  // Exported for the repository's client bundle tests.
  mountCouncil,
  ROUTE_BASE,
  statusLabel,
  decisionLabel,
  formatPct,
}
