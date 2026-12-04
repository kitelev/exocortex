# Build your own command button

> See also: [`apply` in the CLI README](../../packages/cli/README.md#apply) ·
> [Templating (`body_template` grounding)](templating.md) ·
> [Co-location](../explanation/Concepts.md#co-location)

A button on an asset is data, not code. You build it from four ordinary vault
assets, and the same assets drive the CLI (`apply`, `resolve-buttons`) and the
button row in Obsidian:

| Asset                                           | What it says                                                                                     |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| **Binding** (`exocmd__CommandBinding`)          | on assets of which class to show the button; points to the command                               |
| **Command** (`exocmd__Command`)                 | the button label, the name for the CLI (`cliName`); points to its grounding and its precondition |
| **Grounding** (`exocmd__Grounding`)             | what the button changes in the asset (set a property, remove one, create an asset, …)            |
| **Precondition** (`exocmd__AtomicPrecondition`) | when the button is shown: a SPARQL `ASK` over `$target`, the asset the button is on              |

The links go one way: binding → command → grounding and precondition. The
example below builds a **Water** button for plants: it writes
`garden__Plant_state: watered` and is shown only while the plant has no state
yet.

The example uses the published CLI and needs a vault that has the
`exoas-exo` and `exoas-exocmd` AssetSpaces mounted. Run every block from the
root of your vault, in one shell session — later blocks use the variables set
by earlier ones.

## 1. A home for your assets

Give every asset of yours `exo__Asset_isDefinedBy` pointing to an ontology note
of your own: `create` then puts the file into the folder of that note
([co-location](../explanation/Concepts.md#co-location)). Without it, `create`
refuses (exit code 2, nothing written) when assets of the same class already
live in a home elsewhere, and lists those homes with their anchors; for a class
with no home yet it puts the file into `01 Inbox/`.

The ontology note itself has no such anchor yet, and other ontologies already
have homes, so ask for `01 Inbox/` explicitly with `--allow-inbox` and then
move the note into a folder of its own:

```bash
exo() { npx -y @kitelev/exocortex-cli "$@"; }
uid() { sed -n 's/.*"uuid":"\([^"]*\)".*/\1/p'; }

ONTO=$(exo create --class exo__Ontology --label garden --vault . --allow-inbox | uid)
mkdir -p garden && mv "01 Inbox/$ONTO.md" garden/
```

`create` prints the new asset as JSON on its last line
(`{"uuid":"…","path":"…","label":"…"}`); `uid` keeps the UUID.

## 2. A class and an asset to put the button on

```bash
PLANT=$(exo create --class exo__Class --label garden__Plant --vault . \
  --property "exo__Asset_isDefinedBy=[[$ONTO]]" | uid)

FICUS=$(exo create --class garden__Plant --label Ficus --vault . \
  --property "exo__Asset_isDefinedBy=[[$ONTO]]" | uid)
```

## 3. Precondition, grounding, command

```bash
PRE=$(exo create --class exocmd__AtomicPrecondition --label "Plant not watered yet" --vault . \
  --property "exo__Asset_isDefinedBy=[[$ONTO]]" \
  --property 'exocmd__Precondition_sparqlAsk=PREFIX exo: <https://exocortex.my/ontology/exo#> PREFIX garden: <https://exocortex.my/ontology/garden#> ASK { $target exo:Asset_uid ?u . FILTER NOT EXISTS { $target garden:Plant_state ?s } }' \
  | uid)

GRD=$(exo create --class exocmd__Grounding --label "Set plant state to watered" --vault . \
  --property "exo__Asset_isDefinedBy=[[$ONTO]]" \
  --property 'exocmd__Grounding_type=[[cf3bb923-f1f1-40be-b728-782844402426]]' \
  --property 'exocmd__Grounding_targetProperty=garden__Plant_state' \
  --property 'exocmd__Grounding_targetValueLiteral=watered' \
  | uid)

CMD=$(exo create --class exocmd__Command --label "Water" --vault . \
  --property "exo__Asset_isDefinedBy=[[$ONTO]]" \
  --property 'exocmd__Command_cliName=water-plant' \
  --property "exocmd__Command_grounding=[[$GRD]]" \
  --property "exocmd__Command_precondition=[[$PRE]]" \
  | uid)
```

- `cf3bb923-…` is `exocmd__GroundingTypePropertySet` — the `property_set` step
  from `exoas-exocmd`. Other grounding types live next to it in the same
  AssetSpace.
- Keep the SPARQL in single quotes: `$target` must reach the precondition as
  is, not be expanded by the shell.

## 4. Check from the CLI: the command works, the button does not exist yet

```bash
exo resolve-buttons "garden/$FICUS.md" --vault . --json --show-hidden
exo apply water-plant "garden/$FICUS.md" --vault . --dry-run
```

`water-plant` is in neither `visible` nor `hidden` — the asset has no button
for it. The dry run still passes:

```text
🔍 Dry-run: would apply "Water" to "garden/<ficus-uuid>.md" (precondition passed).
```

This is the usual mistake: **the command runs from the CLI, but there is no
button, because nothing binds it to a class.** `apply` looks the command up by
`cliName`; a button needs a binding.

## 5. The binding

```bash
exo create --class exocmd__CommandBinding --label "Water on Plant" --vault . \
  --property "exo__Asset_isDefinedBy=[[$ONTO]]" \
  --property "exocmd__CommandBinding_command=[[$CMD]]" \
  --property "exocmd__CommandBinding_targetClass=[[$PLANT]]"

exo resolve-buttons "garden/$FICUS.md" --vault . --json --show-hidden
```

Now the command is in `visible` (other commands from `exoas-exocmd` are
listed too):

```json
"visible": [
  {
    "id": "<command-uuid>",
    "label": "Water",
    "cliName": "water-plant",
    "category": null
  },
```

## 6. Press it from the CLI

```bash
exo apply water-plant "garden/$FICUS.md" --vault . --yes
exo resolve-buttons "garden/$FICUS.md" --vault . --json --show-hidden
grep 'garden__Plant_state' "garden/$FICUS.md"
```

```text
✅ Applied "Water" to "garden/<ficus-uuid>.md".
```

The plant now has `garden__Plant_state: watered`, and the button moved to
`hidden` — the precondition is evaluated on every call, not once:

```json
"hidden": [
  {
    "id": "<command-uuid>",
    "label": "Water",
    "cliName": "water-plant",
    "category": null,
    "reason": "precondition-false"
  },
```

`[warn]` lines on stderr about other commands of the vault do not affect the
example.

## In Obsidian

The example on this page was run through the CLI only. The plugin builds the
button row from the same bindings, commands and preconditions. It indexes the
whole vault when Obsidian starts, so if the **Water** button is not on the plant
note right after you create the assets, reload Obsidian.

The four assets are ordinary notes: you can create them in Obsidian without the
CLI, with the same frontmatter. The command from step 3, for example:

```yaml
exo__Instance_class:
  - "[[790e5b16-251d-4556-96ac-e5c7f1429b2e]]" # exocmd__Command
exo__Asset_label: Water
exo__Asset_isDefinedBy: "[[<your-ontology-uuid>]]"
exocmd__Command_cliName: water-plant
exocmd__Command_grounding: "[[<grounding-uuid>]]"
exocmd__Command_precondition: "[[<precondition-uuid>]]"
```

On mobile, create the notes in Obsidian; the CLI steps above run on desktop.

## Pick a value YAML keeps as a string

`create` writes `--property` values into YAML frontmatter as they are, without
quotes, and some words are then read back as booleans. With
`exocmd__Grounding_targetValueLiteral` set to these values, `apply` writes into
the plant:

| Value in the grounding | Written by `apply`             |
| ---------------------- | ------------------------------ |
| `yes`, `on`            | `garden__Plant_state: true`    |
| `no`, `off`            | `garden__Plant_state: false`   |
| `watered`              | `garden__Plant_state: watered` |

The example uses `watered` for this reason.

## Further

- [`apply` in the CLI README](../../packages/cli/README.md#apply) — running a
  command against one asset or a selection.
- [Templating](templating.md) — the `body_template` grounding, composed after
  `create_instance`.
- [`exoas-exocmd`](https://github.com/kitelev/exoas-exocmd) — the shipped
  commands, groundings, preconditions and grounding types to copy from.
