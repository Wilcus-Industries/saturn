import PageTransition from "./pageTransition";
import GetStartedLink from "./getStartedLink";

export default function Home() {
    return (
        <PageTransition>
            <div className={"absolute top-5 left-5 right-5 z-10 pl-3 flex flex-col gap-3"}>
                <h1 className={"text-5xl font-mono"}>Saturn</h1>
                <p className={"w-full max-w-100 font-sans"}>
                    Create autonomous agents with no code.
                </p>
                <p className={"w-full max-w-100 font-sans"}>
                    Build agents, Discord and Telegram bots, and content workflows
                    in the Saturn node designer.
                </p>
                <p className={"w-full max-w-100 font-sans"}>
                    Fully open-source on <a href={"https://github.com/Wilcus-Industries/saturn"}
                       target={"_blank"} rel={"noopener noreferrer"}
                       className={"underline underline-offset-4 hover:text-gray-400 transition-colors"}>
                        GitHub
                    </a>.
                </p>
                <div className={"flex flex-row gap-2"}>
                    <GetStartedLink className={`text-background bg-foreground w-30
                                                p-1 flex items-center justify-center
                                                hover:bg-background hover:text-foreground
                                                border-foreground border duration-200
                                                transition-colors`}>
                        <h1>Get Started</h1>
                    </GetStartedLink>
                    <GetStartedLink
                            className={`w-30 p-1 flex items-center justify-center
                                        bg-background border-foreground border
                                        hover:bg-foreground hover:text-background
                                        transition-colors duration-200 cursor-pointer`}>
                        <h1>Sign In</h1>
                    </GetStartedLink>
                </div>
            </div>
        </PageTransition>
    );
}
