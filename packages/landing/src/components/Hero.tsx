import React from "react";
import matter from "gray-matter";
import ReactMarkdown from "react-markdown";
import heroMd from "../../content/hero.md?raw";
import "./hero.css";
import HeroDemo from "./HeroDemo";

const { data } = matter(heroMd);
const title = (data.title as string) || "Trackr";
const kicker = (data.kicker as string) || "";
const subtitle = (data.subtitle as string) || "";
const primaryLabel = (data.primaryLabel as string) || "Sign up";
const secondaryLabel = (data.secondaryLabel as string) || "Learn more";
const installCommand = (data.installCommand as string) || "";
const codexLabel = (data.codexLabel as string) || "";
const codexUrl = (data.codexUrl as string) || "";
const macLabel = (data.macLabel as string) || "Download for macOS";

export const appUrl = (import.meta.env.VITE_APP_URL || "").replace(/\/$/, "");

const Hero: React.FC = () => {
  // Two columns only from 1440px, where the left one (768px) fits the
  // install command on one line; below that the demo goes underneath.
  return (
    <header className="min-h-screen grid grid-cols-1 min-[1440px]:grid-cols-[minmax(0,1fr)_minmax(0,30rem)] content-center items-center gap-12 min-[1440px]:gap-16 px-6 md:px-16 py-16 relative overflow-hidden">
      <div className="flex flex-col min-w-0">
        <img
          src="/trackricon.png"
          alt="Trackr logo"
          className="w-14 h-14 md:w-16 md:h-16 mb-8 select-none"
          draggable={false}
        />
        <p className="text-neon-green uppercase tracking-[0.2em] text-sm md:text-base mb-4">{kicker}</p>
        <h1
          className="text-[clamp(3rem,8vw,8rem)] leading-none font-extrabold uppercase glitch text-neon-purple"
          data-text={title.toUpperCase()}
        >
          {title.toUpperCase()}
        </h1>
        <div className="mt-6 max-w-2xl text-lg md:text-2xl leading-snug font-mono tracking-wide">
          <ReactMarkdown
            components={{
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              p: ({ children }: any) => <p className="inline">{children}</p>,
            }}
          >
            {subtitle}
          </ReactMarkdown>
        </div>
        <div className="mt-10 flex flex-wrap gap-4 md:gap-6">
          <a
            href={`${appUrl}/register`}
            className="inline-block bg-neon-purple px-8 py-3 rounded-md font-semibold shadow-neon text-white hover:scale-105 transition-transform"
          >
            {primaryLabel}
          </a>
          <a
            href="#how"
            className="inline-block border border-neon-purple px-8 py-3 rounded-md font-semibold text-neon-purple hover:bg-neon-purple hover:text-white transition-colors"
          >
            {secondaryLabel}
          </a>
        </div>
        {installCommand && (
          <pre className="mt-10 max-w-full overflow-x-auto whitespace-pre-wrap text-sm md:text-base bg-black/40 border border-neon-purple/40 rounded-md px-4 py-3 text-neon-green">
            {/* Wraps only at spaces: a break after a hyphen would show
                "--" and "marketplace" as two arguments. The prompt can't be
                selected, so what gets copied is the command as is. */}
            <code>
              <span className="select-none" aria-hidden="true">
                ${" "}
              </span>
              {installCommand.split(" ").map((word, i) => (
                <React.Fragment key={i}>
                  {i > 0 && " "}
                  <span className="whitespace-nowrap">{word}</span>
                </React.Fragment>
              ))}
            </code>
          </pre>
        )}
        <div className="mt-6 flex flex-wrap gap-x-6 gap-y-3 text-sm">
          {codexLabel && codexUrl && (
            <a href={codexUrl} className="text-gray-300 underline underline-offset-4 hover:text-white w-fit">
              {codexLabel}
            </a>
          )}
          <a href="/TimeTrack.zip" download className="text-gray-300 underline underline-offset-4 hover:text-white w-fit">
            {macLabel}
          </a>
        </div>
      </div>
      <HeroDemo />
    </header>
  );
};

export default Hero;
