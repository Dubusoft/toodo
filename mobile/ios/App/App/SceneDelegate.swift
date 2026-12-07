import UIKit
import Capacitor

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }

        // The proxy replays cold-start URLs and user activities from connectionOptions to the
        // App plugin on the bridge's first viewDidAppear, so it must observe before the window shows.
        SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)

        window = UIWindow(windowScene: windowScene)
        window?.rootViewController = ToodoBridgeViewController()
        window?.makeKeyAndVisible()
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        SceneDelegateProxy.shared.scene(scene, openURLContexts: URLContexts)
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        SceneDelegateProxy.shared.scene(scene, continue: userActivity)
    }
}
