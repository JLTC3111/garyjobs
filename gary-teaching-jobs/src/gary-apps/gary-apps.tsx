"use client";

import { useEffect, useId, useRef, useState, type AnchorHTMLAttributes, type KeyboardEvent, type ReactNode } from "react";
import { ArrowRight, ArrowUpRight, BriefcaseBusiness, ChevronDown, Compass, House, LayoutGrid, PlaneTakeoff } from "lucide-react";
import { GARY_APPS, garyAppHref, type GaryAppId, type GaryCopy, type GaryLanguage } from "./catalogue";

type AnchorProps = AnchorHTMLAttributes<HTMLAnchorElement> & { href: string };
type SharedProps = { language: GaryLanguage; currentApp?: GaryAppId; className?: string; renderLink?: (props: AnchorProps) => ReactNode };
const appIcons = { home: House, jobs: BriefcaseBusiness, visa: PlaneTakeoff };
const text = (copy: GaryCopy, language: GaryLanguage) => copy[language];
const copy = (language: GaryLanguage, en: string, vi: string) => language === "vi" ? vi : en;

type AppLinkProps = SharedProps & AnchorHTMLAttributes<HTMLAnchorElement> & { app: GaryAppId; path?: string };

function AppLink({ app, path = "/", language, currentApp, renderLink, children, ...props }: AppLinkProps) {
  const external = app !== currentApp;
  const href = garyAppHref(app, path, currentApp);
  const anchor: AnchorProps = { ...props, href, target: external ? "_blank" : undefined, rel: external ? "noopener noreferrer" : undefined };
  anchor.children = <>{children}{external && <span className="gary-apps-sr">{copy(language, " (opens in a new tab)", " (mở trong thẻ mới)")}</span>}</>;
  return renderLink ? renderLink(anchor) : <a {...anchor}/>;
}

export function GaryAppsMenu({ language, currentApp, className = "", renderLink, onFollow, onOpen }: SharedProps & { onFollow?: () => void; onOpen?: () => void }) {
  const [open, setOpen] = useState(false), root = useRef<HTMLDetailsElement>(null), trigger = useRef<HTMLElement>(null), id = useId();
  const shared = { language, currentApp, renderLink };
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", outside);
    return () => { document.removeEventListener("pointerdown", outside); };
  }, [open]);
  function follow() { setOpen(false); onFollow?.(); }
  function keys(event: KeyboardEvent<HTMLDetailsElement>) {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setOpen(false); trigger.current?.focus(); return; }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const links = Array.from(root.current?.querySelectorAll<HTMLAnchorElement>("a[href]") || []), index = links.indexOf(event.target as HTMLAnchorElement);
    if (event.target === trigger.current && ["ArrowDown", "ArrowUp"].includes(event.key)) {
      event.preventDefault(); if (!open) onOpen?.(); setOpen(true); queueMicrotask(() => links[event.key === "ArrowDown" ? 0 : links.length - 1]?.focus()); return;
    }
    if (!open || index < 0) return;
    event.preventDefault(); links[event.key === "Home" ? 0 : event.key === "End" ? links.length - 1 : (index + (event.key === "ArrowDown" ? 1 : -1) + links.length) % links.length]?.focus();
  }
  return <details className={`gary-apps-menu ${className}`} ref={root} open={open} onToggle={event => { if (event.currentTarget.open !== open) setOpen(event.currentTarget.open); }} onKeyDown={keys} onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget as Node)) setOpen(false); }}>
    <summary ref={trigger} aria-expanded={open} aria-controls={id} aria-label={copy(language, "Explore Gary apps and services", "Khám phá các trang và dịch vụ Gary")} onClick={event => { event.preventDefault(); if (!open) onOpen?.(); setOpen(!open); }}><LayoutGrid size={17} aria-hidden="true"/><span>{copy(language, "Other Services", "Dịch Vụ Khác")}</span><ChevronDown size={12} className="gary-apps-chevron" aria-hidden="true"/></summary>
    <nav className="gary-apps-menu-panel" id={id} aria-label={copy(language, "Gary websites and services", "Các trang và dịch vụ Gary")}>
      <div className="gary-apps-menu-heading"><strong>{copy(language, "Three sites. Here for your next step.", "Ba trang. Đồng hành cùng bước tiếp theo.")}</strong><p>{copy(language, "Find the right place to start.", "Tìm nơi bắt đầu phù hợp với bạn.")}</p></div>
      <ul>{GARY_APPS.map(app => { const Icon = appIcons[app.id]; return <li key={app.id}><AppLink {...shared} app={app.id} className={`gary-app-menu-item gary-app-${app.id}`} onClick={follow}><span className="gary-app-mark" aria-hidden="true"><Icon size={22}/></span><span><strong>{text(app.name, language)}{app.id === currentApp && <small>{copy(language, "This site", "Trang hiện tại")}</small>}</strong><span>{text(app.shortDescription, language)}</span><small className="gary-app-menu-host">{app.host}</small></span><ArrowUpRight size={17} aria-hidden="true"/></AppLink></li>; })}</ul>
      <div className="gary-apps-menu-travel"><Compass size={17} aria-hidden="true"/><AppLink {...shared} app="jobs" path="/#life" onClick={follow}>{copy(language, "Travel & life in Vietnam", "Du lịch & cuộc sống tại Việt Nam")}<ArrowUpRight size={14} aria-hidden="true"/></AppLink></div>
      <AppLink {...shared} app="home" path="/services#gary-services" className="gary-apps-menu-all" onClick={follow}>{copy(language, "See all services", "Xem tất cả dịch vụ")}<ArrowRight size={16} aria-hidden="true"/></AppLink>
    </nav>
  </details>;
}
