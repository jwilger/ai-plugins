#!/usr/bin/env bats
setup() {
  tool="$BATS_TEST_DIRNAME/../../plugins/event-modeling/bin/teml"
  flow="$BATS_TEST_DIRNAME/../../plugins/development-system/scripts/workflow.sh"
  cd "$BATS_TEST_TMPDIR"
  git init -q
  git config user.name Test
  git config user.email test@example.org
  git config commit.gpgsign false
  printf '[features]\nevent_modeling = true\n' >.development-system.toml
  cp "$(dirname "$tool")/../example.teml.yaml" order.teml.yaml
}
@test "offline check, board and private diff" {
  "$tool" check order.teml.yaml
  "$tool" render order.teml.yaml | grep -q '<svg'
  run "$tool" diff order.teml.yaml order.teml.yaml
  [ "$status" = 0 ]
  [[ "$output" != *'#m='* ]]
}
@test "approval gates initialization and resumed work" {
  git add .
  git commit -qm initial
  run "$flow" init order local-only create --slice order.teml.yaml#PlaceOrder
  [ "$status" != 0 ]
  [[ "$output" == *unapproved* ]]
  sed -i 's/Approved: false/Approved: true/' order.teml.yaml
  git commit -qam approved
  id=$("$flow" init order local-only create --slice order.teml.yaml#PlaceOrder | jq -er .checkpoint_id)
  "$flow" status "$id"
  sed -i 's/OrderPlaced/OrderSubmitted/g' order.teml.yaml
  run "$flow" status "$id"
  [[ "$output" == *"approval changed"* ]]
}
@test "sketch warnings and string approvals never satisfy inspection" {
  sed '/^apiVersion:/d' order.teml.yaml >sketch.teml.yaml
  run "$tool" inspect sketch.teml.yaml PlaceOrder
  [ "$status" != 0 ]
  sed -i 's/Approved: false/Approved: "true"/' order.teml.yaml
  run "$tool" inspect order.teml.yaml PlaceOrder
  [ "$status" != 0 ]
  echo 'bad: [' >bad.teml.yaml
  run "$tool" render bad.teml.yaml -o bad.svg
  [ "$status" != 0 ]
  [ ! -e bad.svg ]
}
@test "multipart approval includes aggregate dependencies" {
  sed -n '/^slices:/,$p' order.teml.yaml | sed 's/Approved: false/Approved: true/' >part.teml.yaml
  sed -i '/^slices:/,$d' order.teml.yaml
  echo 'include: [part.teml.yaml]' >>order.teml.yaml
  first=$("$tool" inspect order.teml.yaml PlaceOrder)
  echo '# editorial' >>part.teml.yaml
  [ "$first" = "$("$tool" inspect order.teml.yaml PlaceOrder)" ]
  sed -i 's/id: g/id: g, qty: g/' order.teml.yaml
  second=$("$tool" inspect order.teml.yaml PlaceOrder)
  [ "$first" != "$second" ]
}
@test "strict initialization requires classification while advisory projects continue" {
  git add .
  git commit -qm initial
  run "$flow" init strict local-only create
  [ "$status" != 0 ]
  "$flow" init docs local-only explain --exempt documentation:typo
  sed -i 's/true/false/' .development-system.toml
  git commit -qam advisory
  "$flow" init advisory local-only create
}

@test "all requested slices must be approved and only boolean true grants approval" {
  sed -i 's/Approved: false/Approved: true/' order.teml.yaml
  cat >>order.teml.yaml <<'MODEL'
  - CancelOrder:
      agg: Order
      events:
        - OrderCancelled: { id: g }
MODEL
  run "$tool" inspect order.teml.yaml PlaceOrder CancelOrder
  [[ "$status" != 0 && "$output" == *'unapproved slice CancelOrder'* ]]
  sed -i '/^  - CancelOrder:/a\      meta: { Approved: true }' order.teml.yaml
  "$tool" inspect order.teml.yaml PlaceOrder CancelOrder | jq -e '.names == ["PlaceOrder", "CancelOrder"]'
}

@test "bundled TEML executable matches the published pin" {
  printf '%s  %s\n' 91be63f7199aab37a72a04bb15c880faed1c2fc6a8853926d6b7fad14975ddde "$(dirname "$tool")/../vendor/teml.mjs" | sha256sum -c -
}

@test "approval tracks exact multiword references and aggregate names with underscores" {
  sed -i 's/Approved: false/Approved: true/;s/PlaceOrder/Place Order/g;s/- Order:/- _Order:/g;s/agg: Order/agg: _Order/' order.teml.yaml
  git add .
  git commit -qm initial
  id=$("$flow" init named local-only create --slice 'order.teml.yaml#Place Order' | jq -er .checkpoint_id)
  "$flow" status "$id"
  sed -i 's/props: { id: g }/props: { id: g, qty: g }/' order.teml.yaml
  run "$flow" status "$id"
  [[ "$status" != 0 && "$output" == *"approval changed"* ]]
}
