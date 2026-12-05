// The namespaces Capsid looks after by name. The trends read CI for the app repos and the watcher compares their deploys (it reads CI for every mapped repo); carrel and capsomer are for the maintenance pass only.
export const APP_ROSTER = ["capsid", "dustinedwards", "foxhound", "foxing", "germomics"] as const;

const MAINTENANCE_ONLY_ROSTER = ["carrel", "capsomer"] as const;

export const ROSTER = [...APP_ROSTER, ...MAINTENANCE_ONLY_ROSTER] as const;
