# Explorer model setup

Explorer model selection is local configuration. Do not commit provider choices:
Anthropic, Azure OpenAI, and gateway credentials differ between environments.

## Fast setup

Set `PI_EXPLORER_MODEL` before starting pi:

```bash
# Azure OpenAI environment
export PI_EXPLORER_MODEL=azure/gpt-6-luna

# Anthropic environment
export PI_EXPLORER_MODEL=anthropic/claude-opus-5-5
```

Set `PI_EXPLORER_THINKING` only when needed. Default is `low`.

## Persistent per-machine setup

Create `~/.pi/agent/extensions/explorer-models.json`:

```json
{
  "candidates": [
    "azure/gpt-6-luna"
  ]
}
```

Use `anthropic/claude-opus-5-5` (or `anthropic/claude-sonnet-5-5`) instead on
Anthropic-only machines. The Azure provider is `azure` (renamed from
`azure-openai-responses` in Pi 1.0.3, below the supported minimum).
If `PI_CODING_AGENT_DIR` is set, place file under
`$PI_CODING_AGENT_DIR/extensions/explorer-models.json` instead.

`PI_EXPLORER_MODEL` overrides file candidates. Within `candidates`, first model
present in local model registry whose provider has auth configured wins — pi's
catalog also lists models of providers without credentials on this machine, and
those are skipped. `PI_EXPLORER_MODEL` is used as given, auth or not. This is
provider/model selection, not runtime failover after a request fails.

## Warning behavior

If no configured model resolves, Explorer uses parent model and emits a loud TUI
warning plus warning text in tool result. This fallback is functional but not
recommended: parent may be expensive, unavailable to child session, or unsuitable
for readonly exploration. Configure one model before using Explorer.

`explorer-models.json` is ignored by terminal-setup's Git configuration. Keep
machine-specific values local.
