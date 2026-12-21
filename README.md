# murmur-sdk-ts

Launch and interact with [Murmur](https://github.com/murmur-nexus/murmur) capsules from TypeScript.

## Launching a formation

`launchFormation(rosterPath, options)` runs `mur run --roster` for the formation a roster
declares and resolves once its entry member's door is up.

```ts
import { launchFormation } from "@murmur-nexus/murmur-sdk-ts";

const formation = await launchFormation("/path/to/project", {
  workdir: "/path/to/work-folder", // the entry member works here and records under its records group
  context: "review-stage",         // the entry member's task runs under this context id
  task: "Review the change.",
});
console.log(formation.entry.workdir, formation.entry.recordsDir);
```

`workdir` and `context` reach the entry member only; every other member works in a directory of
its own and starts fresh. Launched again with the same `workdir` and `context`, an entry member
whose manifest declares `lifecycle.conversation: threaded` continues its conversation.
`mur run --roster` does not take `--resume`, so there is no `resume` option. A `mur` whose
`mur run --roster` does not take `--workdir` or `--context` is refused with `MurCapabilityError`
before anything starts; set `MURMUR_ASSERT_CAPABILITIES=roster-workdir,roster-context` if that
detection is wrong.

## License

Apache-2.0, see [LICENSE](LICENSE).
