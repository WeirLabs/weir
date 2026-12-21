export const isShellJob = job => job.kind === 'bash' || job.kind === 'pwsh'
