# Several replicas behind one address

Running Folio on Kubernetes with more than one replica: one owner pod per space, coordination
in PostgreSQL, a relay between pods. Tracked in
[issue #39](https://github.com/evergreen-it-dev/folio/issues/39).

| File | Author | What it is |
| --- | --- | --- |
| [proposal.md](proposal.md) | Damien Degois | The design as submitted in the issue, copied unchanged |
| [response.md](response.md) | Sergii Kravtsov | What was verified in the code, where the design holds, what should change, security requirements for the relay, alternatives, a staged plan, answers to the four questions and questions back |

Status on 17 December 2026: under discussion. The response has a follow-up section dated 17 December that answers Damien's comment of 14 December. Nothing in these documents is implemented, and
the staging in the response is a proposal, not a commitment.
