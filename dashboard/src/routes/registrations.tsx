import { browserLoader, viewLoader, viewPage } from "../server/view-route";
import { Registrations } from "../views/Registrations";

export const loader = viewLoader("registrations");
export const clientLoader = browserLoader;
const RegistrationsPage = viewPage(Registrations);
export default RegistrationsPage;
