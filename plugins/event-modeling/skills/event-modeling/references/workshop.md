# From a story to a tested slice

Start with the user's immediate goal. For an existing model, enter at the relevant step. For discovery, facilitate one small decision at a time. Show the emerging sketch after each answer and invite correction. Keep open questions visible in YAML comments. Label suggestions as proposals. Never silently choose a rule, actor, failure response or source of data.

1. Ask for a concrete successful outcome and where the story starts and ends.
2. Brainstorm past-tense business events using the participants' language.
3. Arrange the events on a timeline. Explore alternative outcomes and concurrent work.
4. Storyboard what each actor sees and enters. Include external systems.
5. Identify commands expressing intent and the decisions that accept or reject them.
6. Work backwards from each display to the views, events and original inputs that supply every field.
7. Group changes by the consistency rules they must enforce. Check aggregate identity and timeline boundaries.
8. Connect automation and translation. Walk the timeline with example values, checking for missing producers, unanswered commands and unobserved results.
9. Specify one vertical slice with examples. Ask the human to approve that exact behavior before marking it approved.

## Maintain TEML

Use existing project paths or docs/event-models/<domain>.teml.yaml. Keep the YAML canonical. Sketch with named lists and omit apiVersion until ready for strict checks. For a compliant model use apiVersion teml.org/v-beta-001, metadata.name and typed properties. See [the order example](../../../example.teml.yaml). Use single-key mappings with unique names, e.g. PlaceOrder. The slices list sets timeline order. Preserve comments, metadata, include boundaries and unrelated formatting. Edit the defining part and check from the root.

| Pattern      | Model and acceptance example                                                                                                                        |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| State change | Command to aggregate, producing events. Given prior events, when commanded, then events or a single named error.                                    |
| State view   | Events update a view with screen or automation readers. Given events, then exactly one view instance.                                               |
| Automation   | Read a to-do view and trigger a change slice. Given events, then issued commands or an empty list. Omit when. Ask about retries and duplicate work. |
| Translation  | External system triggers an internal change command. Confirm the field mapping and apply change specifications.                                     |

Run bin/teml check ROOT and distinguish sketch warnings from compliance. Use inspect ROOT to read compliant slices, render ROOT -o BOARD.svg for local visualization, and diff OLD NEW for private Markdown. Never upload model contents or viewer links without explicit permission.

## Review and handoff

Report file, slice, concrete counterexample and question for each gap. Trace types, identity, event order, empty views, rejections and external failures. Distinguish tool diagnostics from unresolved domain questions. When editing behavior or dependencies clear meta.Approved on affected slices. Only set it to boolean true after explicit human agreement. Never infer approval from a passing check.

For implementation, follow the project's development workflow. Run inspect ROOT NAME for each approved slice. Summarize the named actor, inputs, public outcome and acceptance examples. Choose one example and express it as a failing test through the public interface. For PlaceOrder submit id 123 and observe OrderPlaced with the same id. Confirm it fails for the intended reason before implementation. Keep the task, slice and test linked through review. If code contradicts the model, stop and resolve the discrepancy.
