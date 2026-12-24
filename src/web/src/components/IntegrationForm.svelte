<script lang="ts">
  import { Eye, EyeOff, Plus, Trash2 } from '@lucide/svelte';
  import { tick, untrack } from 'svelte';
  import Icon from './Icon.svelte';
  import IconPicker from './IconPicker.svelte';
  import type { FieldDef, IntegrationRow, IntegrationTypeMeta } from '$lib/types';

  type SavePayload = {
    name: string;
    type: string;
    config: Record<string, unknown>;
    enabled: boolean;
    refreshSeconds: number | null;
  };

  // The Refresh input advertises min=5; enforce it here because Save is a
  // click handler, not a form submit, so browser validation never runs.
  const MIN_REFRESH_SECONDS = 5;

  type SaveError = { message: string; field?: string };

  let {
    meta,
    row,
    saving,
    saveError = null,
    onsubmit,
    oncancel,
  }: {
    meta: IntegrationTypeMeta;
    row: IntegrationRow | null;
    saving: boolean;
    saveError?: SaveError | null;
    onsubmit: (payload: SavePayload) => void;
    oncancel: () => void;
  } = $props();

  let dialogEl = $state<HTMLDialogElement | undefined>();

  $effect(() => {
    dialogEl?.showModal();
  });

  // Route every close path through the dialog's own close() so the browser
  // restores focus to whatever triggered the form before we unmount it.
  function requestClose() {
    dialogEl?.close();
  }

  function onBackdropClick(e: MouseEvent) {
    if (e.target === dialogEl) requestClose();
  }

  function defaultConfig(fields: FieldDef[]): Record<string, unknown> {
    const cfg: Record<string, unknown> = {};
    for (const f of fields) {
      if (f.kind === 'list') cfg[f.key] = [];
      else if (f.kind === 'boolean') cfg[f.key] = false;
      else if (f.kind === 'number') cfg[f.key] = undefined;
      else if (f.kind === 'select') cfg[f.key] = f.options?.[0] ?? '';
      else cfg[f.key] = '';
    }
    return cfg;
  }

  // Initialized once from props; the parent remounts this component per open (keyed {#if}).
  let formName = $state(row?.name ?? '');
  let formEnabled = $state(row?.enabled ?? true);
  // Svelte's number binding yields null for an empty input; empty means "use the type default".
  let formRefresh = $state<number | '' | null>(row ? (row.refreshSeconds ?? '') : meta.defaultRefreshSeconds);
  let formConfig = $state<Record<string, unknown>>(row ? { ...row.config } : defaultConfig(meta.fields));
  let revealed = $state<Record<string, boolean>>({});
  let tagDraft = $state<Record<string, string>>({});

  // --- Home Assistant entity picker (homeassistant type only) ---
  // Loads the sanitized entity list from the server (which holds the token)
  // and toggles entity_ids in the same `entities` list the chips above edit,
  // so manually typed/legacy ids keep working with no picker loaded.
  type HaPickerEntity = {
    entityId: string;
    name: string;
    domain: string;
    state: string;
    unit: string | null;
  };
  let haEntities = $state<HaPickerEntity[]>([]);
  let haLoading = $state(false);
  let haError = $state<string | null>(null);
  let haLoaded = $state(false);
  let haSearch = $state('');
  let haDomainFilter = $state('all');

  const haCanLoad = $derived.by(() => {
    const url = typeof formConfig.url === 'string' ? formConfig.url.trim() : '';
    const token = typeof formConfig.token === 'string' ? formConfig.token.trim() : '';
    // Editing an existing row: the saved token is used server-side, so a
    // blank (never returned) token field must not block loading.
    return Boolean(url && (token || row));
  });
  const haDomains = $derived([...new Set(haEntities.map((e) => e.domain))].sort());
  const haVisible = $derived.by(() => {
    const q = haSearch.trim().toLowerCase();
    return haEntities.filter(
      (e) =>
        (haDomainFilter === 'all' || e.domain === haDomainFilter) &&
        (!q || e.name.toLowerCase().includes(q) || e.entityId.toLowerCase().includes(q)),
    );
  });

  async function loadHaEntities() {
    if (haLoading || !haCanLoad) return;
    haLoading = true;
    haError = null;
    try {
      const res = await fetch('/api/integrations/homeassistant/entities', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: typeof formConfig.url === 'string' ? formConfig.url : '',
          token: typeof formConfig.token === 'string' ? formConfig.token : '',
          ...(row ? { id: row.id } : {}),
        }),
      });
      const body = (await res.json().catch(() => null)) as {
        error?: unknown;
        entities?: unknown;
      } | null;
      if (!res.ok) {
        throw new Error(
          typeof body?.error === 'string' && body.error ? body.error : 'Failed to load entities',
        );
      }
      const raw = Array.isArray(body?.entities) ? body.entities : [];
      haEntities = raw.flatMap((entry) => {
        if (typeof entry !== 'object' || entry === null) return [];
        const e = entry as Record<string, unknown>;
        if (typeof e.entityId !== 'string' || !e.entityId) return [];
        return [
          {
            entityId: e.entityId,
            name: typeof e.name === 'string' && e.name ? e.name : e.entityId,
            domain: typeof e.domain === 'string' && e.domain ? e.domain : e.entityId.split('.')[0],
            state: typeof e.state === 'string' ? e.state : 'unknown',
            unit: typeof e.unit === 'string' ? e.unit : null,
          },
        ];
      });
      haLoaded = true;
    } catch (err) {
      haError = err instanceof Error && err.message ? err.message : 'Failed to load entities';
    } finally {
      haLoading = false;
    }
  }

  function toggleHaEntity(entityId: string, checked: boolean) {
    const cur = tags('entities');
    formConfig = {
      ...formConfig,
      entities: checked
        ? cur.includes(entityId)
          ? cur
          : [...cur, entityId]
        : cur.filter((x) => x !== entityId),
    };
  }

  // --- save errors, shown inside the dialog ---
  // Local validation errors keyed by field ('name', 'refreshSeconds', or a
  // config key). Server errors arrive via saveError; editing the named field
  // dismisses its server error so a fixed field doesn't keep reading as wrong.
  let localErrors = $state<Record<string, string>>({});
  let editedSinceError = $state<Record<string, boolean>>({});
  let errorBannerEl = $state<HTMLElement | undefined>();
  let nameInputEl = $state<HTMLInputElement | undefined>();
  let refreshInputEl = $state<HTMLInputElement | undefined>();

  // React only to a NEW server error: reset the edited flags and focus the
  // banner once, when saveError changes to a fresh value. The previous
  // effect also read errorBannerEl, so editing the flagged field (which
  // unmounts the banner) re-ran it, wiping editedSinceError and stealing
  // focus back to the banner after the first keystroke. Reading anything
  // but saveError here would re-subscribe this effect to those changes.
  let handledSaveError: SaveError | null | undefined = undefined;
  $effect(() => {
    const current = saveError;
    if (current === handledSaveError) return;
    handledSaveError = current;
    if (!current) return;
    untrack(() => {
      editedSinceError = {};
    });
    void tick().then(() => {
      if (handledSaveError === current) errorBannerEl?.focus();
    });
  });

  function fieldError(key: string): string | undefined {
    if (localErrors[key]) return localErrors[key];
    if (saveError?.field === key && !editedSinceError[key]) return saveError.message;
    return undefined;
  }

  // The banner carries server failures; a field error the user has already
  // started fixing no longer needs the banner repeating it.
  const bannerMessage = $derived(
    saveError && !(saveError.field && editedSinceError[saveError.field]) ? saveError.message : null,
  );

  function markEdited(key: string) {
    editedSinceError = { ...editedSinceError, [key]: true };
    if (localErrors[key]) {
      const next = { ...localErrors };
      delete next[key];
      localErrors = next;
    }
  }

  type SiteForm = { title?: string; checkUrl?: string; url?: string; icon?: string; okCodes?: number[] };

  // --- tag/chip list fields (subreddits, ICS URLs) ---
  function tags(key: string): string[] {
    const v = formConfig[key];
    return Array.isArray(v) ? v.map((x) => String(x)) : [];
  }
  function addTag(key: string) {
    const raw = (tagDraft[key] ?? '').trim();
    if (!raw) return;
    const parts = raw.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
    const cur = tags(key);
    formConfig = { ...formConfig, [key]: [...cur, ...parts.filter((p) => !cur.includes(p))] };
    tagDraft[key] = '';
  }
  function removeTag(key: string, i: number) {
    formConfig = { ...formConfig, [key]: tags(key).filter((_, idx) => idx !== i) };
  }
  function onTagKey(e: KeyboardEvent, key: string) {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      addTag(key);
    }
  }

  // --- structured monitor sites editor ---
  function sites(key: string): SiteForm[] {
    const v = formConfig[key];
    return Array.isArray(v) ? (v as SiteForm[]) : [];
  }
  function addSite(key: string) {
    formConfig = { ...formConfig, [key]: [...sites(key), { title: '', checkUrl: '' }] };
  }
  function removeSite(key: string, i: number) {
    formConfig = { ...formConfig, [key]: sites(key).filter((_, idx) => idx !== i) };
  }
  function updateSite(key: string, i: number, patch: Partial<SiteForm>) {
    formConfig = { ...formConfig, [key]: sites(key).map((s, idx) => (idx === i ? { ...s, ...patch } : s)) };
  }
  function okCodesValue(s: SiteForm): string {
    return (s.okCodes ?? []).join(', ');
  }
  function setOkCodes(key: string, i: number, raw: string) {
    const codes = raw.split(/[\s,]+/).map((x) => Number(x.trim())).filter((n) => Number.isFinite(n) && n > 0);
    updateSite(key, i, { okCodes: codes.length ? codes : undefined });
  }

  // --- bookmarks links editor ---
  type LinkForm = { title?: string; url?: string; icon?: string };
  function links(key: string): LinkForm[] {
    const v = formConfig[key];
    return Array.isArray(v) ? (v as LinkForm[]) : [];
  }
  function addLink(key: string) {
    formConfig = { ...formConfig, [key]: [...links(key), { title: '', url: '', icon: '' }] };
  }
  function removeLink(key: string, i: number) {
    formConfig = { ...formConfig, [key]: links(key).filter((_, idx) => idx !== i) };
  }
  function updateLink(key: string, i: number, patch: Partial<LinkForm>) {
    formConfig = {
      ...formConfig,
      [key]: links(key).map((l, idx) => (idx === i ? { ...l, ...patch } : l)),
    };
  }
  async function fetchFavicon(key: string, i: number) {
    const link = links(key)[i];
    if (!link?.url?.trim() || link.icon?.trim()) return;
    try {
      const res = await fetch(`/api/favicon?url=${encodeURIComponent(link.url.trim())}`);
      const data = (await res.json()) as { icon: string | null };
      if (data.icon) updateLink(key, i, { icon: data.icon });
    } catch {
      /* leave icon empty — falls back to a glyph */
    }
  }

  // --- calendar feeds: stored as "Name|URL" strings (URL only if unnamed) ---
  type CalForm = { name?: string; url?: string };
  function cals(key: string): CalForm[] {
    const v = formConfig[key];
    if (!Array.isArray(v)) return [];
    return v.map((entry) => {
      const s = String(entry);
      const pipe = s.indexOf('|');
      return pipe > 0 ? { name: s.slice(0, pipe).trim(), url: s.slice(pipe + 1).trim() } : { name: '', url: s.trim() };
    });
  }
  function writeCals(key: string, list: CalForm[]) {
    formConfig = {
      ...formConfig,
      [key]: list.map((c) => (c.name?.trim() ? `${c.name.trim()}|${(c.url ?? '').trim()}` : (c.url ?? '').trim())),
    };
  }
  function addCal(key: string) {
    writeCals(key, [...cals(key), { name: '', url: '' }]);
  }
  function removeCal(key: string, i: number) {
    writeCals(key, cals(key).filter((_, idx) => idx !== i));
  }
  function updateCal(key: string, i: number, patch: Partial<CalForm>) {
    writeCals(key, cals(key).map((c, idx) => (idx === i ? { ...c, ...patch } : c)));
  }

  // Normalize config before save: commit any pending tag, clean monitor sites + calendar feeds.
  function cleanConfig(): Record<string, unknown> {
    for (const key of Object.keys(tagDraft)) if ((tagDraft[key] ?? '').trim()) addTag(key);
    const out: Record<string, unknown> = { ...formConfig };
    for (const [k, v] of Object.entries(out)) {
      if (k === 'sites' && Array.isArray(v)) {
        out[k] = (v as SiteForm[])
          .map((s) => ({
            title: (s.title ?? '').trim() || (s.checkUrl ?? '').trim(),
            checkUrl: (s.checkUrl ?? '').trim(),
            ...(s.url?.trim() ? { url: s.url.trim() } : {}),
            ...(s.icon?.trim() ? { icon: s.icon.trim() } : {}),
            ...(s.okCodes?.length ? { okCodes: s.okCodes } : {}),
          }))
          .filter((s) => s.checkUrl);
      } else if (k === 'icsUrls' && Array.isArray(v)) {
        // drop rows with no URL
        out[k] = (v as string[]).map((s) => String(s).trim()).filter((s) => {
          const pipe = s.indexOf('|');
          return (pipe > 0 ? s.slice(pipe + 1).trim() : s).length > 0;
        });
      } else if (k === 'links' && Array.isArray(v)) {
        out[k] = (v as LinkForm[])
          .map((l) => ({
            title: (l.title ?? '').trim() || (l.url ?? '').trim(),
            url: (l.url ?? '').trim(),
            ...(l.icon?.trim() ? { icon: l.icon.trim() } : {}),
          }))
          .filter((l) => l.url);
      }
    }
    return out;
  }

  function setField(key: string, value: string, kind?: FieldDef['kind']) {
    let parsed: unknown = value;
    if (kind === 'number') parsed = value === '' ? undefined : Number(value);
    formConfig = { ...formConfig, [key]: parsed };
    markEdited(key);
  }

  function submit() {
    const errors: Record<string, string> = {};
    if (!formName.trim()) errors.name = 'Name is required';
    const refresh = formRefresh === '' || formRefresh === null ? null : Number(formRefresh);
    if (refresh !== null && (!Number.isInteger(refresh) || refresh < MIN_REFRESH_SECONDS)) {
      errors.refreshSeconds = `Refresh must be at least ${MIN_REFRESH_SECONDS} seconds`;
    }
    localErrors = errors;
    if (errors.name) {
      nameInputEl?.focus();
      return;
    }
    if (errors.refreshSeconds) {
      refreshInputEl?.focus();
      return;
    }
    onsubmit({
      name: formName.trim(),
      type: meta.type,
      config: cleanConfig(),
      enabled: formEnabled,
      refreshSeconds: refresh,
    });
  }
</script>

<dialog
  bind:this={dialogEl}
  class="form-panel"
  aria-labelledby="form-title"
  onclick={onBackdropClick}
  onclose={oncancel}
>
  <div class="form-head">
    <h2 id="form-title">{row ? 'Edit' : 'Add'} {meta.label}</h2>
    <button type="button" class="iconbtn" onclick={requestClose} aria-label="Close">×</button>
  </div>

  <div class="svc-fields">
    <div class="field">
      <label for="int-name">Name</label>
      <input
        id="int-name"
        type="text"
        bind:value={formName}
        bind:this={nameInputEl}
        oninput={() => markEdited('name')}
        placeholder={`My ${meta.label}`}
        required
        aria-invalid={fieldError('name') ? true : undefined}
        aria-describedby={fieldError('name') ? 'err-name' : undefined}
      />
      {#if fieldError('name')}
        <p class="field-error" id="err-name">{fieldError('name')}</p>
      {/if}
    </div>

    <div class="field row-field">
      <label class="check-label">
        <input type="checkbox" bind:checked={formEnabled} />
        Enabled
      </label>
      <div class="refresh-field">
        <label for="int-refresh">Refresh (seconds)</label>
        <input
          id="int-refresh"
          type="number"
          min={MIN_REFRESH_SECONDS}
          bind:value={formRefresh}
          bind:this={refreshInputEl}
          oninput={() => markEdited('refreshSeconds')}
          placeholder={String(meta.defaultRefreshSeconds)}
          aria-invalid={fieldError('refreshSeconds') ? true : undefined}
          aria-describedby={fieldError('refreshSeconds') ? 'err-refreshSeconds' : undefined}
        />
        {#if fieldError('refreshSeconds')}
          <p class="field-error" id="err-refreshSeconds" role="alert">{fieldError('refreshSeconds')}</p>
        {/if}
      </div>
    </div>

    {#each meta.fields as field}
      <div class="field">
        {#if field.kind !== 'boolean'}
          <label for={`f-${field.key}`}>{field.label}</label>
        {/if}
        {#if field.key === 'sites'}
          <div class="sites-editor">
            {#each sites(field.key) as site, i (i)}
              <div class="site-row">
                <div class="site-row-head">
                  <span class="site-badge">
                    <Icon icon={site.icon?.trim() || 'lucide:globe'} fallback="globe" size={18} />
                  </span>
                  <span class="site-row-title">{site.title?.trim() || site.checkUrl?.trim() || `Service ${i + 1}`}</span>
                  <button type="button" class="btn-icon danger" onclick={() => removeSite(field.key, i)} aria-label="Remove service" title="Remove service">
                    <Trash2 size={15} />
                  </button>
                </div>
                <div class="site-grid">
                  <label class="sub-field">
                    Name
                    <input type="text" placeholder="Jellyfin" value={site.title ?? ''} oninput={(e) => updateSite(field.key, i, { title: e.currentTarget.value })} />
                  </label>
                  <label class="sub-field">
                    Icon <span class="opt">optional</span>
                    <IconPicker value={site.icon ?? ''} onchange={(v) => updateSite(field.key, i, { icon: v })} />
                  </label>
                  <label class="sub-field span2">
                    Status check URL
                    <input type="text" placeholder="http://jellyfin:8096/health" value={site.checkUrl ?? ''} oninput={(e) => updateSite(field.key, i, { checkUrl: e.currentTarget.value })} />
                  </label>
                  <label class="sub-field span2">
                    Link URL <span class="opt">optional — opens on click</span>
                    <input type="text" placeholder="https://jellyfin.example.com" value={site.url ?? ''} oninput={(e) => updateSite(field.key, i, { url: e.currentTarget.value })} />
                  </label>
                  <label class="sub-field span2">
                    OK status codes <span class="opt">optional</span>
                    <input type="text" placeholder="200, 401" value={okCodesValue(site)} oninput={(e) => setOkCodes(field.key, i, e.currentTarget.value)} />
                  </label>
                </div>
              </div>
            {/each}
            <button type="button" class="btn-add-site" onclick={() => addSite(field.key)}>
              <Plus size={14} /> Add service
            </button>
          </div>
        {:else if field.key === 'icsUrls'}
          <div class="sites-editor">
            {#each cals(field.key) as cal, i (i)}
              <div class="site-row">
                <div class="site-row-head">
                  <span class="site-badge"><Icon icon="lucide:calendar" fallback="calendar" size={18} /></span>
                  <span class="site-row-title">{cal.name?.trim() || cal.url?.trim() || `Calendar ${i + 1}`}</span>
                  <button type="button" class="btn-icon danger" onclick={() => removeCal(field.key, i)} aria-label="Remove calendar" title="Remove calendar">
                    <Trash2 size={15} />
                  </button>
                </div>
                <div class="site-grid">
                  <label class="sub-field span2">
                    Name <span class="opt">optional — shown on events</span>
                    <input type="text" placeholder="Work" value={cal.name ?? ''} oninput={(e) => updateCal(field.key, i, { name: e.currentTarget.value })} />
                  </label>
                  <label class="sub-field span2">
                    ICS feed URL
                    <input type="text" placeholder="https://example.com/calendar.ics" value={cal.url ?? ''} oninput={(e) => updateCal(field.key, i, { url: e.currentTarget.value })} />
                  </label>
                </div>
              </div>
            {/each}
            <button type="button" class="btn-add-site" onclick={() => addCal(field.key)}>
              <Plus size={14} /> Add calendar
            </button>
          </div>
        {:else if field.key === 'links'}
          <div class="sites-editor">
            {#each links(field.key) as l, i (i)}
              <div class="site-row">
                <div class="site-row-head">
                  <span class="site-badge">
                    <Icon icon={l.icon?.trim() || 'lucide:globe'} fallback="globe" size={18} />
                  </span>
                  <span class="site-row-title">{l.title?.trim() || l.url?.trim() || `Link ${i + 1}`}</span>
                  <button type="button" class="btn-icon danger" onclick={() => removeLink(field.key, i)} aria-label="Remove link" title="Remove link">
                    <Trash2 size={15} />
                  </button>
                </div>
                <div class="site-grid">
                  <label class="sub-field">
                    Name
                    <input type="text" placeholder="Proxmox" value={l.title ?? ''} oninput={(e) => updateLink(field.key, i, { title: e.currentTarget.value })} />
                  </label>
                  <label class="sub-field">
                    Icon
                    <IconPicker value={l.icon ?? ''} onchange={(v) => updateLink(field.key, i, { icon: v })} />
                  </label>
                  <label class="sub-field span2">
                    Link URL
                    <input type="text" placeholder="https://proxmox.lan:8006" value={l.url ?? ''} oninput={(e) => updateLink(field.key, i, { url: e.currentTarget.value })} onblur={() => fetchFavicon(field.key, i)} />
                  </label>
                </div>
              </div>
            {/each}
            <button type="button" class="btn-add-site" onclick={() => addLink(field.key)}>
              <Plus size={14} /> Add link
            </button>
          </div>
        {:else if field.kind === 'list'}
          <div class="tag-input">
            {#each tags(field.key) as tag, i (i)}
              <span class="tag">{tag}<button type="button" onclick={() => removeTag(field.key, i)} aria-label={`Remove ${tag}`}>×</button></span>
            {/each}
            <input
              type="text"
              class="tag-entry"
              value={tagDraft[field.key] ?? ''}
              oninput={(e) => (tagDraft[field.key] = e.currentTarget.value)}
              onkeydown={(e) => onTagKey(e, field.key)}
              onblur={() => addTag(field.key)}
              placeholder={tags(field.key).length ? 'Add another…' : 'Type and press Enter'}
            />
          </div>
          {#if meta.type === 'homeassistant' && field.key === 'entities'}
            <div class="ha-picker">
              <button
                type="button"
                class="btn-add-site"
                disabled={!haCanLoad || haLoading}
                onclick={loadHaEntities}
              >
                {haLoading ? 'Loading devices…' : 'Load devices from Home Assistant'}
              </button>
              {#if row}
                <p class="ha-picker-hint">Loading uses the saved URL and token when the token field is blank.</p>
              {/if}
              {#if haError}
                <p class="state-msg error" role="alert">{haError}</p>
              {/if}
              {#if haLoaded}
                <div class="ha-picker-filters">
                  <div class="field">
                    <label for="ha-search">Search entities</label>
                    <input id="ha-search" type="search" bind:value={haSearch} placeholder="Name or entity ID" />
                  </div>
                  <div class="field">
                    <label for="ha-domain-filter">Domain</label>
                    <select id="ha-domain-filter" bind:value={haDomainFilter}>
                      <option value="all">All domains</option>
                      {#each haDomains as domain}
                        <option value={domain}>{domain}</option>
                      {/each}
                    </select>
                  </div>
                </div>
                <div class="ha-entity-list" role="group" aria-label="Home Assistant entities">
                  {#each haVisible as entity}
                    <label class="ha-entity-row">
                      <input
                        type="checkbox"
                        checked={tags(field.key).includes(entity.entityId)}
                        onchange={(e) => toggleHaEntity(entity.entityId, e.currentTarget.checked)}
                      />
                      <span class="ha-entity-main">
                        <span class="ha-entity-name">{entity.name}</span>
                        <span class="ha-entity-id">{entity.entityId}</span>
                      </span>
                      <span class="ha-entity-state">{entity.state}{#if entity.unit} {entity.unit}{/if}</span>
                    </label>
                  {:else}
                    <p class="ha-picker-empty">No entities match</p>
                  {/each}
                </div>
                <p class="ha-picker-count">
                  {haEntities.length} loaded · {tags(field.key).length} selected
                </p>
              {/if}
            </div>
          {/if}
        {:else if field.kind === 'boolean'}
          <label class="check-label" for={`f-${field.key}`}>
            <input
              type="checkbox"
              id={`f-${field.key}`}
              checked={formConfig[field.key] === true}
              onchange={(e) =>
                (formConfig = { ...formConfig, [field.key]: e.currentTarget.checked })}
            />
            {field.label}
          </label>
        {:else if field.kind === 'select'}
          <select
            id={`f-${field.key}`}
            value={String(formConfig[field.key] ?? '')}
            onchange={(e) => setField(field.key, e.currentTarget.value, 'select')}
          >
            {#each field.options ?? [] as opt}
              <option value={opt}>{opt}</option>
            {/each}
          </select>
        {:else if field.secret}
          <div class="field-input secret">
            <input
              type={revealed[field.key] ? 'text' : 'password'}
              id={`f-${field.key}`}
              autocomplete="off"
              value={String(formConfig[field.key] ?? '')}
              oninput={(e) => setField(field.key, e.currentTarget.value, field.kind)}
              aria-invalid={fieldError(field.key) ? true : undefined}
              aria-describedby={fieldError(field.key) ? `err-${field.key}` : undefined}
            />
            <button
              type="button"
              class="reveal"
              onclick={() => (revealed[field.key] = !revealed[field.key])}
              aria-label={revealed[field.key] ? 'Hide value' : 'Show value'}
            >
              {#if revealed[field.key]}<EyeOff size={15} />{:else}<Eye size={15} />{/if}
            </button>
          </div>
        {:else}
          <input
            type={field.kind === 'number' ? 'number' : 'text'}
            id={`f-${field.key}`}
            value={formConfig[field.key] != null ? String(formConfig[field.key]) : ''}
            oninput={(e) => setField(field.key, e.currentTarget.value, field.kind)}
            aria-invalid={fieldError(field.key) ? true : undefined}
            aria-describedby={fieldError(field.key) ? `err-${field.key}` : undefined}
          />
        {/if}
        {#if fieldError(field.key)}
          <p class="field-error" id={`err-${field.key}`}>{fieldError(field.key)}</p>
        {/if}
      </div>
    {/each}
  </div>

  {#if bannerMessage}
    <p class="state-msg error form-error" role="alert" tabindex="-1" bind:this={errorBannerEl}>{bannerMessage}</p>
  {/if}

  <div class="settings-footer">
    <button class="btn-cancel" onclick={requestClose}>Cancel</button>
    <button class="btn-save" onclick={submit} disabled={saving || !formName.trim()}>
      {saving ? 'Saving…' : 'Save'}
    </button>
  </div>
</dialog>

<style>
  .form-panel {
    margin: auto;
    padding: 0;
    color: inherit;
    width: min(560px, calc(100vw - 24px));
    max-height: calc(100dvh - 32px);
    display: flex;
    flex-direction: column;
    background: var(--wall);
    border: 1px solid var(--glass-brd);
    border-radius: var(--radius);
    box-shadow: var(--shadow);
    overflow: hidden;
  }
  .form-panel::backdrop {
    background: rgba(0, 0, 0, 0.45);
  }
  .form-head {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 16px 20px;
    border-bottom: 1px solid var(--glass-brd);
  }
  .form-head h2 {
    font-size: 1.1rem;
    font-weight: 800;
  }

  .svc-fields {
    flex: 1 1 auto;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 14px;
    padding: 18px 20px;
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .field label {
    font-size: 0.84rem;
    font-weight: 600;
  }
  .field-error {
    color: var(--down);
    font-size: 0.8rem;
    font-weight: 600;
  }
  input[aria-invalid="true"] {
    border-color: var(--down);
  }
  .form-error {
    flex: 0 0 auto;
    margin: 0 20px 14px;
    padding: 10px 12px;
    border: 1px solid var(--down);
    border-radius: var(--radius-sm);
    font-weight: 600;
  }
  .row-field {
    flex-direction: row;
    align-items: flex-end;
    justify-content: space-between;
    gap: 16px;
  }
  .check-label {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-size: 0.86rem;
    font-weight: 600;
  }
  .refresh-field {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 140px;
  }

  input,
  select {
    width: 100%;
    box-sizing: border-box;
    font-family: inherit;
    /* 16px minimum prevents iOS Safari from zooming in on focus. */
    font-size: 16px;
    background: var(--glass-2);
    border: 1px solid var(--glass-brd);
    border-radius: var(--radius-sm);
    padding: 10px 12px;
    color: var(--ink);
  }
  /* The rule above targets every input; checkboxes must opt out of full-width box styling. */
  input[type="checkbox"] {
    width: 18px;
    height: 18px;
    min-width: 0;
    flex: 0 0 auto;
    padding: 0;
    margin: 0;
    border: none;
    background: none;
    accent-color: var(--accent);
    cursor: pointer;
  }

  /* --- tag/chip list fields --- */
  .tag-input {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    align-items: center;
    padding: 6px;
    background: var(--glass-2);
    border: 1px solid var(--glass-brd);
    border-radius: var(--radius-sm);
  }
  .tag {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 0.8rem;
    padding: 3px 4px 3px 9px;
    border-radius: var(--pill);
    background: var(--surface);
    border: 1px solid var(--glass-brd);
  }
  .tag button {
    width: 18px;
    height: 18px;
    display: grid;
    place-items: center;
    padding: 0;
    border: none;
    border-radius: var(--pill);
    background: transparent;
    color: var(--ink-dim);
    cursor: pointer;
    font-size: 14px;
    line-height: 1;
  }
  .tag button:hover {
    background: var(--glass-brd);
  }
  .tag-entry {
    flex: 1;
    min-width: 140px;
    width: auto;
    border: none;
    background: transparent;
    padding: 4px 6px;
  }

  /* --- structured monitor sites editor --- */
  .sites-editor {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .site-row {
    border: 1px solid var(--glass-brd);
    border-radius: var(--radius-sm);
    background: var(--surface);
    padding: 12px;
  }
  .site-row-head {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-bottom: 12px;
  }
  .site-badge {
    flex: 0 0 auto;
    width: 30px;
    height: 30px;
    display: grid;
    place-items: center;
    border-radius: 8px;
    overflow: hidden;
    background: var(--glass-2);
    border: 1px solid var(--glass-brd);
  }
  .site-badge :global(img),
  .site-badge :global(svg) {
    width: 20px;
    height: 20px;
    object-fit: contain;
  }
  .site-row-title {
    flex: 1;
    min-width: 0;
    font-weight: 700;
    font-size: 0.9rem;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .site-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 10px 12px;
  }
  .sub-field {
    display: flex;
    flex-direction: column;
    gap: 5px;
    min-width: 0;
    font-size: 0.72rem;
    font-weight: 700;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--ink-dim);
  }
  .sub-field input {
    min-width: 0;
    text-transform: none;
    letter-spacing: 0;
    font-weight: 500;
  }
  .sub-field .opt {
    text-transform: none;
    letter-spacing: 0;
    font-weight: 500;
    color: var(--ink-faint);
  }
  .span2 {
    grid-column: 1 / -1;
  }
  .btn-add-site {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    align-self: flex-start;
    padding: 8px 12px;
    font-size: 0.84rem;
    border: 1px dashed var(--glass-brd);
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--ink);
    cursor: pointer;
  }
  .btn-add-site:hover {
    background: var(--glass-2);
  }
  .field-input {
    position: relative;
    display: flex;
  }
  .field-input.secret input {
    padding-right: 42px;
  }
  .reveal {
    position: absolute;
    right: 4px;
    top: 50%;
    transform: translateY(-50%);
    width: 32px;
    height: 32px;
    display: grid;
    place-items: center;
    border: none;
    background: transparent;
    color: var(--ink-faint);
    cursor: pointer;
  }

  .btn-icon {
    width: 34px;
    height: 34px;
    display: grid;
    place-items: center;
    border: 1px solid var(--glass-brd);
    background: var(--glass-2);
    color: var(--ink-dim);
    border-radius: var(--radius-sm);
    cursor: pointer;
  }
  .btn-icon.danger:hover {
    color: var(--down);
    border-color: var(--down);
  }

  .settings-footer {
    flex: 0 0 auto;
    display: flex;
    justify-content: flex-end;
    gap: 12px;
    padding: 14px 20px;
    border-top: 1px solid var(--glass-brd);
    background: var(--glass-2);
  }

  /* --- Home Assistant entity picker --- */
  .ha-picker {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-top: 10px;
  }
  .ha-picker-hint {
    color: var(--ink-faint);
    font-size: 0.75rem;
  }
  .ha-picker-filters {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 10px;
  }
  .ha-entity-list {
    max-height: 240px;
    overflow-y: auto;
    border: 1px solid var(--glass-brd);
    border-radius: var(--radius-sm);
    background: var(--glass-2);
  }
  .ha-entity-row {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 10px;
    border-bottom: 1px solid var(--glass-brd);
    cursor: pointer;
    min-width: 0;
  }
  .ha-entity-row:last-child {
    border-bottom: none;
  }
  .ha-entity-row input[type='checkbox'] {
    flex: none;
  }
  .ha-entity-main {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  .ha-entity-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 0.85rem;
    font-weight: 600;
  }
  .ha-entity-id {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--ink-faint);
    font-size: 0.72rem;
  }
  .ha-entity-state {
    flex: none;
    color: var(--ink-dim);
    font-size: 0.8rem;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .ha-picker-empty {
    padding: 10px;
    color: var(--ink-faint);
    font-size: 0.8rem;
  }
  .ha-picker-count {
    color: var(--ink-faint);
    font-size: 0.76rem;
    font-weight: 600;
  }
  @media (max-width: 640px) {
    .ha-picker-filters {
      grid-template-columns: 1fr;
    }
  }

  @media (max-width: 640px) {
    .form-panel {
      width: calc(100vw - 16px);
      max-height: calc(100dvh - 16px);
    }
    .btn-icon {
      width: 40px;
      height: 40px;
    }
    .tag button {
      width: 26px;
      height: 26px;
      font-size: 16px;
    }
    .site-grid {
      grid-template-columns: 1fr;
    }
    .settings-footer {
      gap: 10px;
    }
    .row-field {
      flex-direction: column;
      align-items: stretch;
      gap: 12px;
    }
  }
</style>
