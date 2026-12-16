import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parse } from "./vendor/yaml.mjs";

const [operation, ...args] = process.argv.slice(2);
function cli(...argv) {
  return execFileSync(
    process.execPath,
    [fileURLToPath(new URL("./vendor/teml.mjs", import.meta.url)), ...argv],
    {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
}
function read(file) {
  const real = fs.realpathSync(file);
  if (!real.startsWith(fs.realpathSync(".") + path.sep))
    throw Error("Model outside project");
  return parse(fs.readFileSync(real, "utf8"));
}
function model(file) {
  const root = read(file);
  const parts = (root.include ?? []).map((name) => {
    const part = read(path.resolve(path.dirname(file), name));
    if (part.include) throw Error("Nested include");
    return part;
  });
  return [root, ...parts];
}
function inspect(file, names) {
  const docs = model(file);
  if (docs[0].apiVersion !== "teml.org/v-beta-001" || !docs[0].metadata?.name)
    throw Error("Expected a compliant TEML root");
  cli("check", file);
  const entries = docs
    .flatMap((doc) => doc.slices ?? [])
    .flatMap(Object.entries);
  const slices = Object.fromEntries(entries);
  if (!names.length) return slices;
  for (const name of names) {
    if (!Object.hasOwn(slices, name) || slices[name]?.meta?.Approved !== true)
      throw Error("Missing or unapproved slice " + name);
  }
  // Trace named dependencies, including upstream events and view writers.
  const definitions = docs.flatMap((doc) =>
    [
      "types",
      "actors",
      "screens",
      "systems",
      "automations",
      "aggs",
      "views",
    ].flatMap((kind) => (doc[kind] ?? []).map((item) => ({ [kind]: item }))),
  );
  function sliceBody({ meta, description, ...behavior }) {
    return behavior;
  }
  const selected = new Set(names);
  const dependencies = new Set();
  let previous;
  do {
    previous = selected.size + dependencies.size;
    const tokens = new Set();
    function collect(value) {
      if (typeof value === "string") {
        tokens.add(value);
        for (const token of value.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? [])
          tokens.add(token);
      } else if (value && typeof value === "object") {
        for (const [key, child] of Object.entries(value)) {
          tokens.add(key);
          collect(child);
        }
      }
    }
    for (const name of selected) collect(sliceBody(slices[name]));
    for (const def of dependencies) collect(def);
    for (const def of definitions) {
      const [item] = Object.values(def);
      if (tokens.has(typeof item === "string" ? item : Object.keys(item)[0]))
        dependencies.add(def);
    }
    for (const [name, slice] of entries)
      if (
        [...(slice.events ?? []), ...(slice.views ?? [])].some((item) =>
          tokens.has(typeof item === "string" ? item : Object.keys(item)[0]),
        )
      )
        selected.add(name);
  } while (previous !== selected.size + dependencies.size);
  const behavior = [
    entries
      .filter(([key]) => selected.has(key))
      .map(([key, slice]) => [key, sliceBody(slice)]),
    ...dependencies,
  ];
  return {
    file,
    names,
    sha256: createHash("sha256")
      .update(
        JSON.stringify(behavior, (_, value) =>
          value && typeof value === "object" && !Array.isArray(value)
            ? Object.fromEntries(
                Object.entries(value).sort(([a], [b]) =>
                  a < b ? -1 : a > b ? 1 : 0,
                ),
              )
            : value,
        ),
      )
      .digest("hex"),
  };
}
try {
  if (operation === "inspect")
    console.log(JSON.stringify(inspect(args[0], args.slice(1))));
  else if (operation === "diff") {
    for (const file of args) if (file !== "/dev/null") model(file);
    process.stdout.write(
      cli("diff", ...args)
        .split("\n")
        .filter((line) => !line.includes("#m="))
        .join("\n"),
    );
  } else if (operation === "render") {
    model(args[0]);
    cli("check", args[0]);
    process.stdout.write(cli("render", ...args));
  } else if (operation === "check") {
    args.forEach(model);
    process.stdout.write(cli("check", ...args));
  } else throw Error("Usage: teml check|render|diff|inspect FILE ...");
} catch (error) {
  if (error.stdout) process.stderr.write(error.stdout);
  console.error(error.message);
  process.exitCode = error.status || 1;
}
