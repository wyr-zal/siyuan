import {Constants} from "../constants";
import {withAPIAppId} from "./fetchAppId";
import {fetchStartupRead} from "../boot/startupRead";
import {fetchOfflineAware} from "./offlineRead";

export const fetchWithAppId: typeof fetch = (input: RequestInfo | URL, init?: RequestInit) =>
    fetchStartupRead(input, withAPIAppId(input, init, Constants.SIYUAN_APPID, document.baseURI, location.origin), fetchOfflineAware);
