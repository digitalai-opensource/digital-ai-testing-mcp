# NOTE: This project uses Appium Grid, which uses the JSON Wire Protocol (JWP) session format
# rather than W3C WebDriver. It is a different execution mode from Appium Server.
# The JWP session format, _elem() wrapper, and pinned dependency versions below
# are required by Appium Grid's protocol and are NOT needed for Appium Server projects.

import unittest
from appium import webdriver
from selenium.webdriver.common.by import By
from appium.webdriver.webelement import WebElement
from selenium.webdriver.support.ui import WebDriverWait
from selenium.webdriver.support import expected_conditions as EC


class LocalAndroidTest(unittest.TestCase):
    testName = '[Enter Test Name here]'
    accessKey = "[Enter Your Access key here]"
    driver = None

    def setUp(self):
        desired_caps = {
            'platformName': 'android',
            'digitalai:testName': self.testName,
            'digitalai:accessKey': self.accessKey,
            'app': '[APP_CLOUD_REF]',
            'appPackage': '[APP_PACKAGE]',
            'appActivity': '[APP_ACTIVITY]',
            'digitalai:deviceQuery': "@os='android' and @category='[Enter PHONE/TABLET here]'",
            'autoDismissAlerts': True,
            # Grants every permission the app declares at install; remove it to test the permission prompts themselves.
            'autoGrantPermissions': True,
        }
        self.driver = webdriver.Remote("[Enter Instance here]/wd/hub", desired_capabilities=desired_caps)
        # System-level overlays (charging dialog, USB prompt) are NOT caught by autoDismissAlerts.
        # If they block tests: self.driver.execute_script("mobile: shell", {"command": "am", "args": ["broadcast", "-a", "android.intent.action.CLOSE_SYSTEM_DIALOGS"]})

    def _elem(self, raw):
        # JWP sessions return element dicts rather than WebElement objects.
        # Wrap into Appium WebElement so .click(), .send_keys(), .is_displayed() etc. work.
        if isinstance(raw, dict):
            eid = raw.get('ELEMENT') or raw.get('element-6066-11e4-a52e-4f735466cecf')
            return WebElement(self.driver, eid)
        return raw

    def _wait(self, by, locator, timeout=20):
        # Explicit wait (presence, not visibility: a JWP session returns a raw dict that has no is_displayed()).
        # Used instead of an implicit wait — never mix the two.
        return self._elem(WebDriverWait(self.driver, timeout).until(EC.presence_of_element_located((by, locator))))

    def _find(self, resource_id):
        return self._wait(By.ID, resource_id)

    def _find_xpath(self, xpath):
        return self._wait(By.XPATH, xpath)

    def [TEST_METHOD](self):
        # [BEGIN_DEMO_STEPS]
        # Use case: log in to the ExperiBank sample app and send a payment to Switzerland.
        # Expected outcome: the payment is confirmed and the app is back on its home screen.
        self._find("com.experitest.ExperiBank:id/usernameTextField").send_keys('company')  # Enter the user name -> expect: the field holds it
        self._find("com.experitest.ExperiBank:id/passwordTextField").send_keys('company')  # Enter the password (the report records typed text: use a test-only account) -> expect: the field holds it
        self._find("com.experitest.ExperiBank:id/loginButton").click()  # Log in -> expect: the home screen with Make Payment
        self._find("com.experitest.ExperiBank:id/makePaymentButton").click()  # Open Make Payment -> expect: the payment form
        self._find("com.experitest.ExperiBank:id/phoneTextField").send_keys('1234567')  # Enter the phone number -> expect: the field holds it
        self._find("com.experitest.ExperiBank:id/nameTextField").send_keys('Jon Snow')  # Enter the payee name -> expect: the field holds it
        self._find("com.experitest.ExperiBank:id/amountTextField").send_keys('50')  # Enter the amount -> expect: the field holds it
        self._find("com.experitest.ExperiBank:id/countryTextField").send_keys('Switzerland')  # Enter the country -> expect: the field holds it
        self._find("com.experitest.ExperiBank:id/sendPaymentButton").click()  # Send the payment -> expect: a confirmation dialog
        self._find_xpath("//*[@resource-id='android:id/button1']").click()  # Confirm the payment -> expect: back on the home screen
        # [END_DEMO_STEPS]

    def tearDown(self):
        # Guarded: when setUp fails the driver is None (or the session is already dead) and an unguarded quit() would
        # replace the real error with its own. quit() always runs so a half-created session releases its device.
        if self.driver is None:
            return
        try:
            print('Report URL: ' + str(self.driver.desired_capabilities.get('digitalai:reportUrl', 'n/a')))
        except Exception:
            pass
        try:
            self.driver.quit()
        finally:
            self.driver = None


if __name__ == '__main__':
    unittest.main()
