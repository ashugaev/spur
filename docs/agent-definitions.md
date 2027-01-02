# Manage agent definitions

Open **Agent definitions** from the dashboard project menu. Choose a project to see its definitions. **Dashboard** returns to the original project filter.

- Select **New definition**, enter an ID, name, runtime and prompt, then save. The ID stays fixed after creation.
- Select a definition to edit it. Empty model and mode fields use configured defaults. **Max copies** starts at one.
- Under **On done**, choose a starting status and a different destination from the project's workflow. The transition applies on eligible completion while the task still has its starting status.
- Select **Delete** and confirm the definition and project.

If a write is unconfirmed, refresh the definitions and review the saved version before submitting another change. See the [task agent API](daemon-api.md#task-routes) for completion rules.
