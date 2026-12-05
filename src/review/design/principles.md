# Design & Architecture Review Principles

Source-cited baseline for every lens in Bumblebee's v2 holistic design reviewer. Each move must map to at least one
principle here and name the refactoring by its catalog name.

Sources, abbreviated in the tables:

- **APoSD**: Ousterhout, *A Philosophy of Software Design* (2nd ed.)
- **CA**: Martin, *Clean Architecture* (ADP, SDP, DIP, Composition Root)
- **WELC**: Feathers, *Working Effectively with Legacy Code*
- **Refactoring**: Fowler, *Refactoring* (2nd ed.) catalog
- **POODR**: Metz, *Practical Object-Oriented Design*
- **Metz-WA**: Metz, "The Wrong Abstraction" (2016 essay)
- **CC**: Martin, *Clean Code* / *Agile Software Development* (SRP, OCP)
- **VCP**: Vercel composition patterns (rule names cited below)
- **Local heuristics**: operational review rules stated in this file and the design-reviewer persona.

## Boundaries

| Principle | Source | Smell it catches | Catalog refactoring |
| --- | --- | --- | --- |
| Acyclic Dependencies Principle (ADP): no dependency cycles between modules | CA ch. 14 | Bidirectional directory/module pairs or runtime value cycles forcing two owners to change together | Move Function, Extract Module, Dependency Inversion |
| Stable Dependencies Principle (SDP): depend in the direction of stability | CA ch. 14 | Lower-level/shared subsystem importing from volatile CLI, local runner, or orchestration layer | Move Function, Extract Interface (port) |
| Dependency Inversion: high-level policy and low-level adapters depend on owned abstractions | CA ch. 11 | Callers bypassing a facade/port to reach into concrete adapter internals, or half-migrations leaving two competing paths | Hide Delegate, Replace Direct Call with Interface Method |
| Composition Root wires dependencies at the edge | CA ch. 26 | Duplicated bootstrap/wiring across multiple entry points, or non-root modules pulling global service locators | Extract Composition Helper, Introduce Parameter |
| Single Source of Truth for architectural wiring | Local heuristics | Runtime policy or adapter configuration split inconsistently across config files and hardcoded branches | Consolidate Wiring, Parameterize Function |

## Depth

| Principle | Source | Smell it catches | Catalog refactoring |
| --- | --- | --- | --- |
| Deep modules: small interface, lots of behaviour behind it | APoSD ch. 4 | Interface as complex as implementation | Inline Function, Combine Functions into Class |
| Pass-through methods add interface without behaviour | APoSD ch. 7 | Wrapper that forwards same args to one callee | Inline Function, Remove Middle Man |
| Information leakage: same knowledge in two modules | APoSD ch. 5 | Two modules that must change together for one fact | Move Function, Extract Class |
| Temporal decomposition: split by when, not by what | APoSD ch. 5 | `init`/`process`/`finalize` triplets sharing hidden state | Combine Functions into Class |
| Configuration parameters pushed to callers are leaked decisions | APoSD ch. 7 | Options threaded through layers so a leaf can read them | Introduce Parameter Object, Replace Parameter with Query |
| Define errors out of existence | APoSD ch. 10 | Interface that forces every caller to handle a case the module could absorb | Replace Error Code with Exception (or absorb) |
| Deletion test: delete the module; if complexity vanishes it was a pass-through | Local heuristics | Any candidate shallow module | Inline Function |

## Seam placement

| Principle | Source | Smell it catches | Catalog refactoring |
| --- | --- | --- | --- |
| A seam is where behaviour can change without editing in place | WELC ch. 4 | Dependency instantiated inside several modules | Extract Function, Parameterize Function, Introduce Parameter |
| One adapter is a hypothetical seam; two is real | Local heuristics | Interface with a single implementation and nothing varying | Inline Class (remove the port) |
| Dependency categories decide the test strategy | Local heuristics | In-process logic hidden behind a mockable port | Inline Class; test through the interface |
| General-purpose modules are deeper | APoSD ch. 6 | Module specialized to one caller's shape | Generalize (Change Function Declaration), Replace Temp with Query |
| Pull complexity downward | APoSD ch. 8 | Caller does work the module should do | Move Function, Extract Function |
| Keep I/O at the edge, logic pure | POODR ch. 3 | Domain rule inside transport/UI layer; side effects where a return value would do | Separate Query from Modifier, Extract Function |
| Depend on abstractions you own, not concrete externals | POODR ch. 3 | Third-party client or retry loop duplicated inside business logic | Extract Interface (port), Extract Function, Introduce Parameter |

## Composition

| Principle | Source | Smell it catches | Catalog refactoring |
| --- | --- | --- | --- |
| Avoid boolean props; compose parts instead | VCP `architecture-avoid-boolean-props` | `isX`/`hasY`/`showZ` accumulating on one component | Replace Parameter with Explicit Methods, Extract Component |
| Compound components with shared context | VCP `architecture-compound-components` | Monolithic component with many rendering modes | Extract Component + Provider |
| Explicit variants over mode switches | VCP `patterns-explicit-variants` | `switch(variant)` or `if (mode ===)` ladder | Replace Conditional with Polymorphism |
| Provider is the only place that knows how state is managed | VCP `state-decouple-implementation` | Consumers reaching into state shape | Encapsulate Variable, Hide Delegate |
| Prefer composition over inheritance and over flags | POODR ch. 8, Refactoring "Flag Argument" | Behaviour selected by argument value | Replace Flag Argument with Explicit Function, Replace Type Code with Subclasses/Strategy |
| Tell, don't ask | POODR ch. 4 | Parent inspecting child internals then acting | Move Function, Hide Delegate |
| Open for extension, closed for modification | CC (OCP) | Every new case edits the same `switch` | Replace Conditional with Polymorphism, Strategy |

## Reuse

| Principle | Source | Smell it catches | Catalog refactoring |
| --- | --- | --- | --- |
| Duplication is cheaper than the wrong abstraction | Metz-WA | Shared helper full of parameters and branches to serve unrelated callers or different contracts | Inline Function back into callers, then re-extract the true common part |
| Rule of three: abstract on the third occurrence, not the first | Refactoring ch. 3 "Duplicated Code"; Metz-WA | Helper generalized for a second use that does not exist | Do nothing, or Inline Function |
| Structural duplication counts even when text differs | Refactoring "Duplicated Code" | Same mechanism & contract with different names across siblings | Extract Function, Form Template Method, Pull Up Method |
| Search before you write | Local heuristics | New util duplicating an existing module with the same contract | Reuse Existing, Delete Duplicate |
| Copy-with-tweak: the delta is a parameter or a slot | Refactoring "Parameterize Function" | Near-copy of a sibling | Parameterize Function, Extract Component with slot |
| Somewhat general-purpose: general enough for two real callers, no more | APoSD ch. 6 | Over-general helper with one caller | Change Function Declaration (narrow) |

## Cohesion

| Principle | Source | Smell it catches | Catalog refactoring |
| --- | --- | --- | --- |
| Single responsibility: one reason to change | CC (SRP) | File or class whose exports/state serve unrelated callers or lifecycles | Extract Class, Move Function, Split Module |
| Divergent change: one module changed for many reasons | Refactoring "Divergent Change" | Same file touched by every unrelated feature PR | Extract Class, Split Phase |
| Shotgun surgery: one change touches many modules | Refactoring "Shotgun Surgery" | Concept spread over tiny files that only change together | Move Function, Inline Class, Combine Functions into Class |
| Together vs apart: bring together if shared info, simplify interface, or eliminate duplication | APoSD ch. 9 | Split too fine or bundled too coarse | Inline Class or Extract Class |
| Feature envy: a function uses another module's data more than its own | Refactoring "Feature Envy" | Helper that reaches into a sibling's state | Move Function |
| Data clumps travel together | Refactoring "Data Clumps" | Same 4+ params passed across sibling functions | Introduce Parameter Object, Extract Class |

## Sketch rules

An optional `sketch` must:

- Show interface only: signatures, props, or exports. No implementation bodies.
- Stay <= 12 lines.
- Conserve concepts: remove at least as many concepts, seams, or duplicated paths as it adds.

## What is not a finding

- Naming, formatting, import order, comment style.
- Correctness bugs, races, security, missing tests.
- Any move without verbatim verified quotes for both `at` and at least one distinct `neighbor`.
- Any extraction without a second existing caller.
- High fan-out on a Composition Root (`cli.ts`, `server.ts`, `main.ts`) that is purely assembling dependencies.
- Any principle applied against explicit repo convention in base-branch `AGENTS.md`, `CLAUDE.md`, or `.bumblebee/REVIEW.md`.
