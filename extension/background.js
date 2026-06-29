// VibeStream Extension — Background Service Worker

// Listen for video count updates from content script
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === 'videoCount') {
        const count = msg.count || 0;
        if (count > 0) {
            chrome.action.setBadgeText({ text: String(count), tabId: sender.tab.id });
            chrome.action.setBadgeBackgroundColor({ color: '#3b82f6', tabId: sender.tab.id });
        } else {
            chrome.action.setBadgeText({ text: '', tabId: sender.tab.id });
        }
    }
    if (msg.type === 'getVideos') {
        // Forward to content script in active tab
        chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
            if (tabs[0]) {
                chrome.tabs.sendMessage(tabs[0].id, { type: 'scanVideos' }, (response) => {
                    sendResponse(response);
                });
            } else {
                sendResponse({ videos: [] });
            }
        });
        return true; // async response
    }
});
