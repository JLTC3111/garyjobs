export type GaryAppId = "home" | "jobs" | "visa";
export type GaryLanguage = "en" | "vi";
export type GaryCopy = { en: string; vi: string };
export type GaryApp = {
  id: GaryAppId; name: GaryCopy; url: string; host: string;
  shortDescription: GaryCopy;
};

// Shared, public information only. Keep URLs here rather than in individual pages.
export const GARY_APPS: readonly GaryApp[] = [
  {
    id: "home", name: { en: "Gary Home", vi: "Tìm Nhà" }, url: "https://garyhome.vn/", host: "garyhome.vn",
    shortDescription: { en: "Apartments, rentals & viewings in Hanoi", vi: "Căn hộ, nhà cho thuê & lịch xem tại Hà Nội" },
  },
  {
    id: "jobs", name: { en: "Gary Jobs", vi: "Tìm Việc" }, url: "https://jobs.garyhome.vn/", host: "jobs.garyhome.vn",
    shortDescription: { en: "Teaching jobs, recruitment & life in Vietnam", vi: "Việc làm giảng dạy, tuyển dụng & cuộc sống Việt Nam" },
  },
  {
    id: "visa", name: { en: "Gary Visa Service", vi: "Dịch Vụ Visa" }, url: "https://visa.garyhome.vn/", host: "visa.garyhome.vn",
    shortDescription: { en: "Visas, work permits & document support", vi: "Visa, giấy phép lao động & hỗ trợ hồ sơ" },
  },
];

export function garyAppHref(appId: GaryAppId, path = "/", currentApp?: GaryAppId) {
  const app = GARY_APPS.find(app => app.id === appId);
  if (!app) throw new Error("Unknown Gary app");
  const target = new URL(path, app.url);
  if (target.origin !== new URL(app.url).origin) throw new Error("Service links must stay on the chosen Gary site");
  return appId === currentApp ? target.pathname + target.search + target.hash : target.href;
}
