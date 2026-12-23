# The model catalogue

The catalogue is what aipp knows about each model: whether it takes tools,
images and documents, whether it has a reasoning control, whether it can
answer in a JSON schema, how large its context window and its answer can
be, and whether it is still offered. Routing uses it so that a request is
only moved to a model that can serve it (Task 109).

Prices are not part of it. Prices come from Tokemetry
([budget.md](budget.md), decision D-013).

## Where the facts come from

Three layers. A later layer wins over an earlier one field by field, so an
owner record that sets one capability leaves the rest of the model's record
as it was.

| Layer         | Where it lives                                    | Changed by            |
| ------------- | ------------------------------------------------- | --------------------- |
| Shipped       | Inside the program                                | A new release         |
| Refreshed     | `model-catalogue.json` in the aipp home directory | `aipp models refresh` |
| Owner records | `models.catalogue.overrides` in `config.json`     | You                   |

The shipped layer is a snapshot of [models.dev](https://models.dev) (MIT
licence) taken on 2026-12-23, plus a few records checked by hand against
the vendor's own model card (the GLM and Ergo models). Where both describe
a model, the hand-checked record wins.

models.dev was chosen over the two other public lists that were looked at
(LiteLLM's price file and OpenRouter's model list) because it lists each
provider's models under the ids that provider's API takes, which is the id
aipp sends. It is maintained by its contributors and aipp has not checked
it against the providers. A wrong fact is corrected with an owner record.

Claude on Amazon Bedrock or Google Vertex AI that has no record of its own
uses the Anthropic record of the same model.

## What it changes

1. **A model aipp chooses must be shown to serve the request.** A fallback,
   a cross-provider equivalent, a complexity tier, a cascade step and an
   overflow candidate are used only when the catalogue says `supported` for
   everything the request carries: tools, a reasoning control, an image, a
   document, a JSON schema. A model whose record says nothing about a
   needed capability, and a model with no record, are left out. Before,
   only a recorded `unsupported` excluded a model, and five models had
   records.
2. **The model you asked for is not replaced.** If you send an image to a
   text-only model, the request goes to that model and its provider
   answers. The catalogue can be out of date; the provider is the
   authority on its own model.
3. **A complexity tier or cascade step that cannot serve the request is
   skipped.** With `routing.mode: complexity`, an image request keeps the
   model it asked for when the tier model takes no images (reason
   `complexity:<band>:capability`). With `routing.mode: cascade`, steps
   that cannot serve the request are left out, the first one included.
4. **An overflow candidate must be in the catalogue at all**, whatever the
   request carries. A model that has left its provider's list would
   otherwise be chosen, paid for and fail.
   See [dynamic-routing.md](dynamic-routing.md).
5. **Responses requests translated to Chat Completions go by the model's
   record.** Whether `reasoning.effort` and `parallel_tool_calls` are sent
   on is decided per model. The provider-wide setting is used only when the
   model's record says nothing. Example: GLM-5.2 gets the reasoning
   control, GLM-5-Turbo of the same provider does not, and the response
   says so in `x-aipp-transform`.

## The alias header

When the model name you send stands for another model, every response says
so:

```
x-aipp-model-alias: claude-opus-4-5=anthropic/claude-opus-4-6
```

The value is `<name sent>=<provider>/<model>`. It is present on answers,
errors and cached answers of all three surfaces, for built-in aliases
(`sonnet`, `claude-opus-4-5`) and for names you map in `models.overrides`.
It is absent when the name is the model's own id, with or without the
provider in front (`anthropic/claude-opus-4-6`).

It describes the name only. A model changed later by routing is declared by
the headers of that feature (`x-aipp-downgraded`, `x-aipp-overflow`).

## Commands

```
aipp models status                 What is in effect, its age, and names the routing tables use that it lacks
aipp models refresh                Fetch the catalogue anew and write it to the aipp home directory
aipp models refresh --dry-run      Fetch and check; write nothing
```

`aipp models refresh` contacts the one address in
`models.catalogue.refreshUrl` and nothing else. Nothing is fetched unless
you run it: the gateway never contacts that address. Redirects are not
followed. The gateway reads the new file at its next start.

A refresh is refused, and the catalogue in use left as it is, when:

- the address answers with anything but 200;
- the download is not the one pinned in `models.catalogue.sha256`;
- the download is not JSON, is not a catalogue, or holds fewer than 50
  usable models;
- the download holds fewer than half as many models as the catalogue in
  use;
- the download is larger than 64 MiB.

`aipp doctor` shows the catalogue's size and age and warns when the facts
are older than `models.catalogue.maxAgeDays`. `aipp models status` exits 1
in the same case.

Both commands also list the model names that the built-in routing tables
(aliases, cross-provider equivalents, downgrade pairs, quality tiers) and
your `routing.crossProviderCascade.modelMapping` use but the catalogue does
not hold. Such a model is never chosen for a request that needs a
capability, and never as an overflow candidate. This is a listing, not a
warning: models.dev may not list a model that still exists. If you know a
listed model exists, add an owner record for it.

## Settings

| Field                         | Default                       | Meaning                                                                               |
| ----------------------------- | ----------------------------- | ------------------------------------------------------------------------------------- |
| `models.catalogue.refreshUrl` | `https://models.dev/api.json` | The one address `aipp models refresh` contacts.                                       |
| `models.catalogue.format`     | `models-dev`                  | Format of the download: `models-dev`, or `aipp` for a file in the format shown below. |
| `models.catalogue.sha256`     | unset                         | SHA-256 of the only download to accept. Unset: any download that passes the checks.   |
| `models.catalogue.maxAgeDays` | `60`                          | `aipp doctor` warns when the facts are older than this.                               |
| `models.catalogue.overrides`  | `[]`                          | Your own records.                                                                     |

An owner record names a provider and a model id and any of the facts:

```json
{
  "models": {
    "catalogue": {
      "overrides": [
        {
          "provider": "openai",
          "id": "gpt-5.4-mini",
          "contextLimit": 400000,
          "outputLimit": 128000,
          "lifecycle": "ga",
          "capabilities": {
            "tools": "supported",
            "vision": "supported",
            "documents": "unsupported",
            "reasoning": "supported",
            "structuredOutput": "supported",
            "promptCaching": "supported"
          }
        }
      ]
    }
  }
}
```

A capability is `supported`, `unsupported`, `conditional` (supported with
restrictions; counts as supported) or `unknown`. `lifecycle` is `ga`,
`preview`, `deprecated` or `retired`.

A file in the `aipp` format is
`{ "schemaVersion": 1, "generatedAt": "<ISO time>", "source": "<text>", "models": [<records as above>] }`.

## What the checksums show

The refreshed file carries a SHA-256 over its records. A file that was cut
short or edited by hand no longer matches it, is not used, and is reported
by the gateway at start, by `aipp doctor` and by `aipp models status`. The
shipped catalogue is used instead.

That checksum does not show who wrote the file. Anyone who can write the
aipp home directory can write a file with a matching checksum.

`aipp models refresh` prints the SHA-256 of what it downloaded. models.dev
publishes no checksum and signs nothing, so aipp cannot check that a
download is what its maintainers published. To accept only a document you
have looked at, run `aipp models refresh --dry-run`, review, and put the
printed value in `models.catalogue.sha256`; a later refresh then accepts
that document only.

## What a refreshed file cannot do

A refreshed file holds facts about models. Where requests go is decided by
tables inside the program and by your config: aliases, cross-provider
equivalents, downgrade pairs and quality tiers. A downloaded file cannot
add a model to any of them. It can only widen or narrow which of the
models you already route to are considered able to serve a request.

## For maintainers

`aipp models refresh --snapshot src/models/catalogue-snapshot.json` writes
the download as the file that ships with the program, without touching the
catalogue in use. `test/routing/table-check.test.ts` then shows which names
the routing tables use that the new snapshot lacks.
