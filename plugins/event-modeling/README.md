# Event Modeling

Install with `codex plugin add event-modeling@ai-plugins`. Ask Codex to facilitate an Event Modeling workshop or review a TEML board. Requires Node.js 18+ and no server. Run the installed plugin's bin/teml from the project directory. Model files and included parts must stay inside it.

## Example

Ask “What happens when a customer places an order?” Agree that a new order produces OrderPlaced with the submitted ID. Sketch the timeline, clarify duplicate submissions, then refine the first scenario as in [example.teml.yaml](example.teml.yaml). From this directory run the following.

```sh
bin/teml check example.teml.yaml
bin/teml render example.teml.yaml -o /tmp/orders.svg
bin/teml inspect example.teml.yaml
```

After a human approves PlaceOrder, set its meta.Approved to true and commit the model. Run `bin/teml inspect example.teml.yaml PlaceOrder` for approval evidence. Follow [development-system handoff](../development-system/skills/development-workflow/references/teml.md) to start an increment, test the observed event first, implement, review and recheck before delivery. Compare revisions with `bin/teml diff OLD NEW`. Viewer URLs are omitted because they carry model contents.

## Sources

Facilitation adapts [John Wilger's CC0 skill](https://github.com/jwilger/agent-skills/blob/forgejo/workflow-migration/skills/event-modeling/SKILL.md) and the Event Modeling practices of Adam Dymitruk and Martin Dilger. See the [TEML specification](https://teml.org/docs/example/specification/).

The unmodified [official CLI](https://tools.teml.org/teml.mjs) from [teml-tools](https://github.com/TEML-Org/teml-tools/tree/89beee1b5a9f001dfd9bd71b8c6ec67eb323c6b1) has SHA-256 `91be63f7199aab37a72a04bb15c880faed1c2fc6a8853926d6b7fad14975ddde` (Marc Talcott, Apache-2.0). Both bundles include yaml 2.9.1 (Eemeli Aro, ISC). See vendor/LICENSE-teml and vendor/LICENSE-yaml. Rebuild the standalone parser from the repository root with `node_modules/.bin/esbuild node_modules/yaml/browser/index.js --bundle --format=esm --minify --outfile=plugins/event-modeling/vendor/yaml.mjs`.
