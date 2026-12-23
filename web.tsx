// The browser on the page: the kind's title, icon, make form and its one view.

import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { PublicIcon, thingPage } from "@earendil-works/pi-roam/v1/web";
import { BrowserMake } from "./browser-make.tsx";
import { BrowserScreen, WINDOW_READ } from "./browser-view.tsx";
import { WindowKind, WindowView } from "./contract.ts";
import { messages } from "./messages.ts";

export default defineFacet((_host, self) => {
	thingPage(self, WindowKind, {
		title: messages.message("kindTitle"),
		icon: PublicIcon,
		make: { component: BrowserMake },
		views: [
			{ id: WindowView, title: messages.message("view"), area: "main", component: BrowserScreen, read: WINDOW_READ },
		],
	});
	self.contribute(Translations, messages.translations);
});
